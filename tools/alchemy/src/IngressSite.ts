/**
 * A static site served by the shared Caddy file server on the ingress host
 * (docs/design/static-site-placement.md). The resource owns two things there: the release folder
 * `<releases>/<name>/<digest>/` and the site's Traefik route file. Creating or updating it runs a
 * batch job that writes both (src/IngressSiteJob.ts); deleting it removes the route file and
 * leaves the release folders, which a rollback reuses.
 *
 * A live stage declares a public route for a site that `placement.json` places on `ingress`. A
 * staged copy declares a tailnet-only route whatever the live placement, with its own Tailscale
 * Service, so a develop push shows a site before it is released. A move between backends is one
 * placement edit: the stage that no longer declares a resource deletes it in the same deploy.
 */
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as FileSystem from "effect/FileSystem";
import { BuildStore } from "./BuildStore.ts";
import { tailnetEntrypoint, tailnetPath } from "./Job.ts";
import { Nomad } from "./Nomad.ts";
import { backendOf, readPlacement } from "./Placement.ts";
import { assetsSetting, releaseOf } from "./SiteRelease.ts";
import { SiteEntry } from "./StaticSite.ts";
import { derive, type StagedCopy } from "./StageName.ts";
import * as Job from "./IngressSiteJob.ts";

/** Who may reach the site: its public host, or the tailnet alone. */
const Access = S.Union([
  S.Struct({ access: S.Literal("public"), host: SiteEntry.fields.host }),
  S.Struct({ access: S.Literal("tailnet") }),
]);

export const IngressSiteProps = S.Struct({
  /**
   * The site's name: its folder under the releases folder, its route file and its routers. A
   * name is a DNS label, so it also names the Tailscale Service of a tailnet route.
   */
  name: S.String.check(S.isPattern(/^[a-z][a-z0-9-]{0,62}$/)),
  /** The release's hexadecimal digest; the release folder's name. */
  digest: S.String.check(S.isPattern(/^[0-9a-f]{64}$/)),
  route: Access,
  /** The page, relative to the release's root, that a path with no file gets. */
  spaFallback: SiteEntry.fields.spaFallback,
  /**
   * The release's files on the runner. Each run unpacks them into a new folder, so the diff
   * leaves this out: only a new digest or route changes the site.
   */
  directory: S.String,
});
export type IngressSiteProps = typeof IngressSiteProps.Type;

export interface IngressSite extends Alchemy.Resource<
  "Ingress.Site",
  IngressSiteProps,
  { id: string; name: string; digest: string }
> {}
export const IngressSite = Alchemy.Resource<IngressSite>("Ingress.Site");

/** The logical ID of a site's resource; readers of the state find it by this ID. */
export const resourceId = (name: string) => `ingress-site-${name}`;

/**
 * The resource a stage of `cartridge` declares, none when the cartridge has no site, or when a
 * live stage's site is placed elsewhere. A live stage's site has a release, which `planOrDeploy`
 * unpacked into the folder `SITE_ASSETS` names; a staged copy sent by hand has none and declares
 * nothing.
 *
 * A staged copy's site is named by the copy itself: `<app>-site-staged` for the develop copy,
 * which differs from `<app>-staged` that a staged service of the same name as the app would
 * already hold with its Tailscale Service and tailnet path.
 */
export const forStage = Effect.fn("IngressSite.forStage")(function* (
  cartridge: { readonly name: string; readonly site?: SiteEntry },
  copy: Option.Option<StagedCopy>,
) {
  const { site } = cartridge;
  if (site === undefined) return Option.none<IngressSiteProps>();
  if (Option.isNone(copy) && backendOf(yield* readPlacement(), cartridge.name) !== "ingress") {
    return Option.none<IngressSiteProps>();
  }
  const release = releaseOf(site);
  if (Option.isNone(release)) return Option.none<IngressSiteProps>();
  return Option.some<IngressSiteProps>({
    name: Option.match(copy, {
      onNone: () => cartridge.name,
      onSome: (copy) => derive(copy, `${cartridge.name}-site`),
    }),
    digest: release.value.digest.replace(/^sha256:/, ""),
    route: Option.isSome(copy) ? { access: "tailnet" } : { access: "public", host: site.host },
    spaFallback: site.spaFallback,
    directory: yield* Config.String(assetsSetting),
  });
});

/**
 * The text of the site's Traefik route file. Both headers are always set: Traefik replaces a
 * client's value of a header the route sets, and an empty `X-Site-Fallback` turns the fallback
 * off (nixos/atheist/static-sites-operations.md). Router and middleware names carry the site's
 * name, because every file in the routes folder shares one namespace.
 */
export const routeFile = (site: IngressSiteProps): string => {
  const router = `site-${site.name}`;
  const release = `${router}-release`;
  const tailnet = site.route.access === "tailnet";
  const strip = `${router}-strip`;
  const unprefix = `${router}-unprefix`;
  const lines = [
    `[http.routers.${router}]`,
    `entryPoints = [${toml(tailnet ? tailnetEntrypoint.name : "web")}]`,
    `rule = ${toml(
      site.route.access === "public"
        ? `Host(\`${site.route.host}\`)`
        : `PathPrefix(\`${tailnetPath(site.name)}\`)`,
    )}`,
    'service = "static-sites@file"',
    `middlewares = [${(tailnet ? [strip, unprefix, release] : [release]).map(toml).join(", ")}]`,
    "",
    `[http.middlewares.${release}.headers.customRequestHeaders]`,
    `X-Site-Release = ${toml(`${site.name}/${site.digest}`)}`,
    `X-Site-Fallback = ${toml(site.spaFallback === undefined ? "" : `/${site.spaFallback}`)}`,
  ];
  // Tailscale Serve puts the job's path before each request; the path tells the routes apart.
  // StripPrefix records what it removed in X-Forwarded-Prefix, which the file server never
  // needs, so a second middleware clears it (as Job.ts does for a job's tailnet route).
  if (tailnet) {
    lines.push(
      "",
      `[http.middlewares.${strip}.stripPrefix]`,
      `prefixes = [${toml(tailnetPath(site.name).slice(0, -1))}]`,
      "",
      `[http.middlewares.${unprefix}.headers.customRequestHeaders]`,
      'X-Forwarded-Prefix = ""',
    );
  }
  return `${lines.join("\n")}\n`;
};

/**
 * A TOML basic string. JSON's escapes are TOML's, and DEL is the one control character that
 * JSON leaves raw and TOML forbids.
 */
const toml = (value: string) => JSON.stringify(value).replaceAll("\u007f", "\\u007f");

/** Whether a deploy must run the job: only the site's identity counts, not the temporary folder. */
export const sameSite = (olds: IngressSiteProps, news: IngressSiteProps) =>
  routeFile(olds) === routeFile(news);

export const IngressSiteProvider = () =>
  Provider.effect(
    IngressSite,
    Effect.gen(function* () {
      const services = yield* Effect.context<
        Nomad | BuildStore | FileSystem.FileSystem | ChildProcessSpawner
      >();
      return IngressSite.Provider.of({
        list: () => Effect.succeed([]),
        stables: ["id", "name"],
        diff: ({ olds, news }) =>
          Effect.succeed(
            sameSite(olds, news as IngressSiteProps) ? { action: "noop" as const } : undefined,
          ),
        reconcile: ({ news, fqn }) =>
          Job.publish({
            name: news.name,
            digest: news.digest,
            directory: news.directory,
            route: routeFile(news),
          }).pipe(
            Effect.as({ id: fqn, name: news.name, digest: news.digest }),
            Effect.provide(services),
          ),
        // The state alone names the site; a destroy of the stage has no cartridge to read.
        delete: ({ olds }) => Job.withdraw(olds.name).pipe(Effect.provide(services)),
      });
    }),
  );
