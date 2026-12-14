/**
 * A tailnet route: the Tailscale Service `svc:<job>` on the control host, which serves
 * `https://<job>.<tailnet>.ts.net` and forwards to Traefik's tailnet entrypoint under the job's
 * path (docs/design/tailnet-routes.md). Each route has its own host name, so a browser keeps each
 * app's cookies apart; a port of one shared name could not.
 */
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import { tailnetEntrypoint, tailnetPath } from "./Job.ts";
import { Nomad } from "./Nomad.ts";
import { dependencyRegistrationRetry, firstServiceLocation } from "./ServiceRegistration.ts";
import { routeTag, serviceName, TailnetServices } from "./Tailnet.ts";

export const TailscaleServeProps = S.Struct({
  /** The Nomad job the route reaches; it names the Service and the path Traefik routes on. */
  job: S.String,
});
export type TailscaleServeProps = typeof TailscaleServeProps.Type;

export interface TailscaleServe extends Alchemy.Resource<
  "Tailscale.Serve",
  TailscaleServeProps,
  { id: string; service: string; url: string }
> {}
export const TailscaleServe = Alchemy.Resource<TailscaleServe>("Tailscale.Serve");

/**
 * The Nomad service of Traefik, which serves the tailnet entrypoint (platform/ingress).
 * Serve reaches it at the LAN address that Nomad registers for it.
 */
export const ingressService = "traefik";

export const TailscaleStatus = S.Struct({
  Self: S.Struct({
    DNSName: S.NonEmptyString,
    AllowedIPs: S.Array(S.String).pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
  }),
});
export type TailscaleStatus = typeof TailscaleStatus.Type;

const WebHandlers = S.Record(
  S.String,
  S.Struct({ Handlers: S.Struct({ "/": S.Struct({ Proxy: S.String }) }) }),
).pipe(S.withDecodingDefaultKey(Effect.succeed({})));

// Tailscale omits a map when it holds no entry, so `{}` means an empty config. Web holds the
// host's own name and ports: the fleet page, and the port leases of routes made before Services.
export const ServeStatus = S.Struct({
  Web: WebHandlers,
  Services: S.Record(S.String, S.Struct({ Web: WebHandlers })).pipe(
    S.withDecodingDefaultKey(Effect.succeed({})),
  ),
});
export type ServeStatus = typeof ServeStatus.Type;

/** What the host's Service for `job` forwards to; none when the host serves no such Service. */
export const serviceTarget = (status: ServeStatus, job: string): Option.Option<string> =>
  Option.flatMap(Option.fromNullishOr(status.Services[serviceName(job)]), (service) =>
    Option.fromNullishOr(Object.values(service.Web)[0]?.Handlers["/"].Proxy),
  );

/** Whether control has approved the host for a Service with `addresses`. */
export const isApproved = (status: TailscaleStatus, addresses: ReadonlyArray<string>) =>
  addresses.some((address) =>
    status.Self.AllowedIPs.includes(`${address}/${address.includes(":") ? 128 : 32}`),
  );

/**
 * tailscaled sends its advertised Services to control in one update for edits close together, so
 * a clear and a serve in the same second reach control as no change. 15 s apart was measured to
 * work (2026-11-25).
 */
const withdrawalGap = Duration.seconds(15);

/** Approval took about 3 s when measured; the wait allows for a slow control plane. */
const approvalWait = Duration.seconds(60);
const approvalPoll = Duration.seconds(2);

/** The route's address: the job's name in place of the host's in the host's MagicDNS name. */
export const routeUrl = (status: TailscaleStatus, job: string) =>
  `https://${job}.${status.Self.DNSName.replace(/\.$/, "").split(".").slice(1).join(".")}`;

/**
 * The host's own status, as `tailscale status --json` answers it. Its Self.DNSName is the
 * host's MagicDNS name, which the fleet service derives Nomad's UI base from.
 */
export const selfStatus = () => decodeCommand(TailscaleStatus, ["status", "--json"]);

/**
 * A route made before Services leased an HTTPS port of the host's own name and recorded it in
 * its output. That port still carries the shared-name cookies, so the route's next reconcile or
 * delete turns it off. Outputs written since record no port.
 */
const LeasedPort = S.Struct({ port: S.Number });
export const leasedPort = (output: unknown): Option.Option<number> =>
  Option.map(S.decodeUnknownOption(LeasedPort)(output), ({ port }) => port);

export const servesPort = (status: ServeStatus, port: number) =>
  Object.keys(status.Web).some((address) => address.endsWith(`:${port}`));

export class TailscaleServeError extends S.TaggedError<TailscaleServeError>()(
  "TailscaleServeError",
  {
    operation: S.String,
    detail: S.String,
  },
) {
  override get message() {
    return `Tailscale Serve ${this.operation}: ${this.detail}`;
  }
}

/**
 * Define the job's Service, then serve it: a host that advertises an undefined Service is never
 * approved. The tailnet policy approves the host by the Service's tag, in seconds, but the first
 * request waits up to a minute while the host fetches the name's certificate.
 */
export const TailscaleServeProvider = Provider.effect(
  TailscaleServe,
  Effect.gen(function* () {
    const nomad = yield* Nomad;
    const services = yield* TailnetServices;

    // One owner for the host's serve config. Each route is its own resource, and Alchemy runs
    // resources with no edge between them in parallel, so two routes of one deploy would otherwise
    // read and write that config at once. Only the host's `tailscale serve` calls hold this lock.
    // The HTTP calls to control (defineService, deleteService) and the approval wait stay outside
    // it, so a slow approval or API call does not hold up the other routes.
    const serveConfig = yield* Semaphore.make(1);
    const exclusive = Semaphore.withPermits(serveConfig, 1);
    // Applies the lock at a locked step's definition, so each step is one named function.
    const locked =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        step: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        exclusive(step(...args));

    /** Points the job's Service at `target`, replacing what is served there. */
    const serveRoute = locked(
      Effect.fn("TailscaleServe.serveRoute")(function* (
        job: string,
        target: string,
        created: boolean,
      ) {
        const status = yield* decodeCommand(ServeStatus, ["serve", "status", "--json"]);
        const served = serviceTarget(status, job);
        // An advertise from before the Service existed is never approved, so a new Service
        // starts from a cleared config. Otherwise serving again replaces the target in place.
        if (created && Option.isSome(served)) {
          yield* commandOutput(["serve", "clear", serviceName(job)]);
          yield* Effect.sleep(withdrawalGap);
        }
        if (created || Option.getOrUndefined(served) !== target) {
          yield* commandOutput(["serve", `--service=${serviceName(job)}`, "--https=443", target]);
        }
      }),
    );

    /** Clears the job's Service from the host's config, when the host serves it. */
    const clearService = locked(
      Effect.fn("TailscaleServe.clearService")(function* (job: string) {
        const status = yield* decodeCommand(ServeStatus, ["serve", "status", "--json"]);
        if (Option.isSome(serviceTarget(status, job))) {
          yield* commandOutput(["serve", "clear", serviceName(job)]);
        }
      }),
    );

    /** Turns off the port a route leased before Services, when the host still serves it. */
    const releaseLease = locked(
      Effect.fn("TailscaleServe.releaseLease")(function* (output: unknown) {
        const port = leasedPort(output);
        if (Option.isNone(port)) return;
        const status = yield* decodeCommand(ServeStatus, ["serve", "status", "--json"]);
        if (servesPort(status, port.value)) {
          yield* commandOutput(["serve", `--https=${port.value}`, "off"]);
        }
      }),
    );

    /**
     * The host's status once control has approved it for the Service: its own AllowedIPs then
     * hold one of the Service's addresses. Fails when that takes longer than `approvalWait`.
     */
    const awaitApproval = (job: string, addresses: ReadonlyArray<string>) =>
      decodeCommand(TailscaleStatus, ["status", "--json"]).pipe(
        Effect.repeat({
          until: (self) => isApproved(self, addresses),
          schedule: Schedule.spaced(approvalPoll),
          times: Math.ceil(Duration.toMillis(approvalWait) / Duration.toMillis(approvalPoll)),
        }),
        Effect.filterOrFail(
          (self) => isApproved(self, addresses),
          () =>
            new TailscaleServeError({
              operation: `approve ${serviceName(job)}`,
              detail: `control did not approve this host within ${Duration.format(approvalWait)}; check autoApprovers for ${routeTag} in the tailnet policy`,
            }),
        ),
      );

    return TailscaleServe.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["id"],
      reconcile: Effect.fn(function* ({ news, output, fqn }) {
        const ingress = yield* firstServiceLocation(
          ingressService,
          nomad.service(ingressService),
          dependencyRegistrationRetry,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new TailscaleServeError({ operation: "find ingress", detail: cause.message }),
          ),
        );
        const target = `http://${ingress.Address}:${tailnetEntrypoint.port}${tailnetPath(news.job)}`;
        const { created, addresses } = yield* services.defineService(news.job);
        yield* serveRoute(news.job, target, created);
        const self = yield* awaitApproval(news.job, addresses);
        // The old port goes off only once the Service answers, so the route is never down.
        yield* releaseLease(output);
        return { id: fqn, service: serviceName(news.job), url: routeUrl(self, news.job) };
      }),
      delete: Effect.fn(function* ({ olds, output }) {
        // A route stored before Services has props `{ path }` and only a port lease.
        const job = Option.map(
          S.decodeUnknownOption(TailscaleServeProps)(olds),
          (props) => props.job,
        );
        if (Option.isSome(job)) {
          yield* clearService(job.value);
          yield* services.deleteService(job.value);
        }
        yield* releaseLease(output);
      }),
      read: ({ output }) => Effect.succeed(output),
    });
  }),
);

const commandOutput = Effect.fn("TailscaleServe.commandOutput")(function* (
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make("tailscale", args, { stdout: "pipe", stderr: "pipe" }),
  );
  const [stdout, stderr, code] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr)),
      handle.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (code !== 0)
    return yield* new TailscaleServeError({ operation: args.join(" "), detail: stderr.trim() });
  return stdout;
}, Effect.scoped);

const decodeCommand = <A extends S.Constraint>(schema: A, args: ReadonlyArray<string>) =>
  commandOutput(args).pipe(
    Effect.flatMap((text) =>
      S.decodeUnknownEffect(S.fromJsonString(schema))(text).pipe(
        Effect.mapError(
          (cause) => new TailscaleServeError({ operation: args.join(" "), detail: cause.message }),
        ),
      ),
    ),
  );
