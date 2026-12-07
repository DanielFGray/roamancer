/**
 * The Nomad batch jobs that write and remove a static site on the ingress host
 * (docs/design/static-site-placement.md). The runner tars the release's folder, puts the tar and
 * the site's route file in the `builds` bucket, and runs a job on the node that holds the shared
 * file server. The job writes the files there and exits, so no process stays behind per site.
 *
 * The job follows src/BuildJob.ts: the Nomad client fetches the artifacts from presigned URLs,
 * so the task holds no credential. Everything that varies enters as an artifact or as a
 * validated name in the task's environment, never as text in the script or in a Nomad
 * interpolation.
 */
import { Console, Effect, FileSystem, Schema as S } from "effect";
import { untilEnded } from "./BatchRun.ts";
import { buildahImage, placementFailure } from "./BuildJob.ts";
import { BuildStore } from "./BuildStore.ts";
import * as Exec from "./Exec.ts";
import { Nomad } from "./Nomad.ts";
import * as TaskLog from "./TaskLog.ts";
import { JobCommandError } from "./queue/Run.ts";

/** Where the shared file server reads releases and Traefik reads routes, on the ingress host. */
export const releasesFolder = "/srv/www";
export const routesFolder = "/var/lib/traefik-routes";

/** The file a site's route lives in. The prefix keeps it apart from the routes NixOS links. */
export const routeFileName = (name: string) => `site-${name}.toml`;

/** How long a presigned URL works: the wait for placement and the image pull, no longer. */
const artifactSeconds = 600;
const runLimit = "5 minutes";
const task = "site";
const logLines = 40;

export class IngressSiteJobFailed extends S.TaggedError<IngressSiteJobFailed>()(
  "IngressSiteJobFailed",
  { message: S.String },
) {}

/** What the write job needs to know about one site release. */
export interface SiteRelease {
  /** The site's name: its folder under the releases folder and its route file's name. */
  readonly name: string;
  /** The release's hexadecimal digest; the release folder's name. */
  readonly digest: string;
  /** The folder of the release's files on the runner. */
  readonly directory: string;
  /** The text of the site's route file. */
  readonly route: string;
}

/**
 * Write the release folder, unless one is there, and the route file. The job copies into a
 * temporary name and renames, so a copy that stops half way never counts as the release, and
 * writes the route file in a subfolder of the routes folder that Traefik does not read and
 * renames it into place, so Traefik never reads half a file.
 */
export const publish = Effect.fn("IngressSiteJob.publish")(function* (release: SiteRelease) {
  const store = yield* BuildStore;
  const fs = yield* FileSystem.FileSystem;
  const nomadJob = yield* jobName("write", release.name);
  const work = yield* fs.makeTempDirectoryScoped();
  const tarFile = `${work}/site.tar`;
  const routeFile = `${work}/route.toml`;
  yield* packRelease(release.directory, tarFile);
  yield* fs.writeFileString(routeFile, release.route);
  const tarObject = `${nomadJob}.tar`;
  const routeObject = `${nomadJob}.toml`;
  yield* Effect.gen(function* () {
    yield* store.put(tarObject, tarFile);
    yield* store.put(routeObject, routeFile);
    yield* run(
      nomadJob,
      writeJobSpec({
        nomadJob,
        name: release.name,
        digest: release.digest,
        tarUrl: yield* store.getUrl(tarObject, artifactSeconds),
        routeUrl: yield* store.getUrl(routeObject, artifactSeconds),
      }),
    );
  }).pipe(
    Effect.ensuring(
      Effect.all(
        [
          store.remove(tarObject).pipe(Effect.catch(report("delete release tar"))),
          store.remove(routeObject).pipe(Effect.catch(report("delete route file"))),
        ],
        { discard: true },
      ),
    ),
  );
}, Effect.scoped);

/** Remove the site's route file. Release folders stay: a later release or a rollback reuses them. */
export const withdraw = Effect.fn("IngressSiteJob.withdraw")(function* (name: string) {
  const nomadJob = yield* jobName("remove", name);
  yield* run(nomadJob, removeJobSpec({ nomadJob, name }));
});

/**
 * Archive a release folder for the write job. The folder is a private temporary directory
 * (mode 0700), and tar records that mode on the archive's root entry. The ingress host's Nomad
 * client unpacks the archive as the host's root, and the job's rootless container cannot read a
 * root-owned 0700 folder, so every entry is stored readable by all, owned by uid 0.
 */
export const packRelease = (directory: string, tarFile: string) =>
  Exec.run("tar", [
    ...["--create", "--file", tarFile, "--owner=0", "--group=0", "--numeric-owner"],
    ...["--mode=u+rwX,go+rX,go-w", "--directory", directory, "."],
  ]);

/** A job name no earlier run of the site used, because Nomad purges a job's allocations late. */
const jobName = (action: "write" | "remove", name: string) =>
  Effect.sync(() => `site-${action}-${name}-${crypto.randomUUID().slice(0, 8)}`);

/** Run the job to its end and fail with the task's own output unless it completed. */
const run = Effect.fn("IngressSiteJob.run")(function* (
  nomadJob: string,
  spec: ReturnType<typeof writeJobSpec> | ReturnType<typeof removeJobSpec>,
) {
  const nomad = yield* Nomad;
  yield* Effect.gen(function* () {
    yield* nomad.registerBatch(spec);
    yield* Console.log(`Submitted Nomad job ${nomadJob}`);
    const allocation = yield* untilEnded(nomadJob, runLimit).pipe(
      Effect.catchTag("JobCommandError", (error) =>
        nomad.evaluations(nomadJob).pipe(
          Effect.map(placementFailure),
          Effect.orElseSucceed(() => ""),
          Effect.flatMap((why) =>
            Effect.fail(
              new JobCommandError({
                message: why === "" ? error.message : `${error.message}: ${why}`,
              }),
            ),
          ),
        ),
      ),
    );
    if (allocation.ClientStatus === "complete") return;
    const lines = yield* TaskLog.ofAllocation(nomad, allocation, logLines);
    return yield* new IngressSiteJobFailed({
      message: [
        `${nomadJob} ended ${allocation.ClientStatus}`,
        ...lines.map((line) => line.message),
        ...(allocation.TaskStates?.[task]?.Events ?? []).map(
          (event) => `${event.Type}: ${event.DisplayMessage}`,
        ),
      ].join("\n"),
    });
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "IngressSiteJobFailed"
        ? error
        : new IngressSiteJobFailed({ message: `${nomadJob}: ${error.message}` }),
    ),
    Effect.ensuring(nomad.stop(nomadJob).pipe(Effect.catch(report("stop Nomad job")))),
  );
});

/** Report a cleanup failure on the runner's output and carry on. */
const report = (step: string) => (error: { readonly message: string }) =>
  Console.error(`cleanup: ${step} failed: ${error.message}`);

// The script is fixed text. Its two variables are validated names: the app name pattern and a
// hexadecimal digest.
const writeScript = [
  "set -eu",
  `release="${releasesFolder}/$SITE/$RELEASE"`,
  'if [ ! -d "$release" ]; then',
  `  mkdir -p "${releasesFolder}/$SITE"`,
  `  rm -rf "${releasesFolder}/$SITE/.$RELEASE.tmp"`,
  `  cp -R /local/site "${releasesFolder}/$SITE/.$RELEASE.tmp"`,
  `  chmod -R a+rX "${releasesFolder}/$SITE/.$RELEASE.tmp"`,
  `  mv "${releasesFolder}/$SITE/.$RELEASE.tmp" "$release"`,
  "fi",
  // Traefik's file provider reads subfolders too, but only files that end in .toml or .yaml,
  // so the half-written copy ends in .tmp until the rename.
  'cp /local/route.toml "/routes/.site-$SITE.toml.tmp"',
  'chmod a+r "/routes/.site-$SITE.toml.tmp"',
  'mv "/routes/.site-$SITE.toml.tmp" "/routes/site-$SITE.toml"',
].join("\n");

const removeScript = ["set -eu", 'rm -f "/routes/site-$SITE.toml"'].join("\n");

/**
 * The batch job that writes a release. It binds the two host folders by path through the Podman
 * driver's `volumes`, as BuildJob binds its cache, so the host needs no Nomad host volume for
 * them and Traefik's read-only mount of the routes folder is untouched.
 */
export const writeJobSpec = (input: {
  readonly nomadJob: string;
  readonly name: string;
  readonly digest: string;
  readonly tarUrl: string;
  readonly routeUrl: string;
}) =>
  jobSpec({
    nomadJob: input.nomadJob,
    env: { SITE: input.name, RELEASE: input.digest },
    script: writeScript,
    volumes: [`${releasesFolder}:${releasesFolder}`, `${routesFolder}:/routes`],
    artifacts: [
      { GetterSource: input.tarUrl, RelativeDest: "local/site" },
      // One file, not an archive: `file` mode writes it at the destination path.
      { GetterSource: input.routeUrl, GetterMode: "file", RelativeDest: "local/route.toml" },
    ],
  });

export const removeJobSpec = (input: { readonly nomadJob: string; readonly name: string }) =>
  jobSpec({
    nomadJob: input.nomadJob,
    env: { SITE: input.name },
    script: removeScript,
    volumes: [`${routesFolder}:/routes`],
    artifacts: [],
  });

const jobSpec = (input: {
  readonly nomadJob: string;
  readonly env: Readonly<Record<string, string>>;
  readonly script: string;
  readonly volumes: ReadonlyArray<string>;
  readonly artifacts: ReadonlyArray<Readonly<Record<string, string>>>;
}) => ({
  ID: input.nomadJob,
  Name: input.nomadJob,
  Type: "batch",
  Datacenters: ["dc1"],
  // The node that holds the shared file server (nixos/atheist/nomad.nix sets the meta).
  Constraints: [{ LTarget: "${meta.ingress}", Operand: "=", RTarget: "true" }],
  TaskGroups: [
    {
      Name: "site",
      Count: 1,
      // A failed write is final: the next deploy of the site tries again.
      RestartPolicy: { Attempts: 0, Mode: "fail" },
      ReschedulePolicy: { Attempts: 0, Unlimited: false },
      Tasks: [
        {
          Name: task,
          Driver: "podman",
          // The driver's default socket is the nomad user's rootless Podman, where the
          // container's root is the nomad user that owns both host folders.
          Config: {
            image: buildahImage,
            volumes: input.volumes,
            command: "/bin/sh",
            args: ["-c", input.script],
          },
          Env: input.env,
          Resources: { CPU: 100, MemoryMB: 64 },
          // The Nomad client fetches the artifacts, so the task holds no credential. No Identity
          // block: the task gets no workload identity file or variable.
          Artifacts: input.artifacts,
        },
      ],
    },
  ],
});
