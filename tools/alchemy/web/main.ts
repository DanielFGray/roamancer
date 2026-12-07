/**
 * The fleet page's entry module: mounts the shared component in the browser and
 * feeds it the snapshot API's reads.
 *
 * The snapshot stream is the host's source: one read per cache window, a failed
 * read as a message rather than a stream failure, and the next success clears it.
 * The page also reloads itself when a rebuild serves a different script, so an
 * open tab picks up the page `ops rebuild` installs.
 */
import { Effect, Layer, Schedule, Stream } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { BrowserHost } from "effect/ui/html";
import { FleetApi, snapshotTtl } from "../src/fleet/Api.ts";
import { Message, SnapshotStream } from "../src/fleet/Component.ts";
import { FleetPage } from "./FleetPage.ts";

/**
 * Reload once the fleet service serves a newer page. A rebuild replaces the page
 * with the runner, and a tab opened before it keeps running the old bundle, whose
 * Snapshot schema can reject the newer runner's snapshot. The build names each
 * script by a hash of its content, so this page is current while the served
 * index.html still loads this script. A failed read (the service restarting)
 * changes nothing; the snapshot banner shows it.
 */
const reloadWhenReplaced = Effect.gen(function* () {
  // Bun's dev server bundles this module in the browser and marks its script, so
  // import.meta.url is this file's source URL and can never match the served one.
  if (document.querySelector("script[data-bun-dev-server-script]") !== null) return;
  const index = new URL("/", location.origin);
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const html = yield* client.get(index).pipe(Effect.flatMap((response) => response.text));
  const scripts = Array.from(
    new DOMParser().parseFromString(html, "text/html").querySelectorAll("script[type=module][src]"),
    (script) => new URL(script.getAttribute("src")!, index).href,
  );
  if (scripts.length > 0 && !scripts.includes(import.meta.url)) location.reload();
}).pipe(Effect.ignore);

/**
 * The host's snapshot source: one read per cache window, after the reload check.
 * The fleet service keeps one snapshot for this long, so reading more often
 * gains nothing. A failed read is a message; the next success clears it.
 */
const snapshots = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* HttpApiClient.make(FleetApi, { baseUrl: location.origin });
    const readSnapshot = client.fleet.snapshot().pipe(
      Effect.match({
        onSuccess: (snapshot) => Message.SnapshotReceived({ snapshot }),
        onFailure: (error) => Message.SnapshotFailed({ reason: error.message }),
      }),
    );
    return Stream.fromEffectSchedule(
      Effect.andThen(reloadWhenReplaced, readSnapshot),
      Schedule.spaced(snapshotTtl),
    );
  }),
).pipe(Stream.provide(FetchHttpClient.layer));

const main = Layer.launch(
  BrowserHost.mount(FleetPage, {}, document.getElementById("app")!).pipe(
    Layer.provide(Layer.succeed(SnapshotStream, snapshots)),
  ),
);

Effect.runFork(main);
