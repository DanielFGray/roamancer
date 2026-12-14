import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess } from "effect/process";
import * as Spawner from "effect/process/ChildProcessSpawner";
import { Nomad } from "./Nomad.ts";
import { unusedNomad } from "./testing/unused.ts";
import { TailnetServices } from "./Tailnet.ts";
import {
  isApproved,
  leasedPort,
  routeUrl,
  ServeStatus,
  servesPort,
  serviceTarget,
  TailscaleServe,
  TailscaleServeProvider,
  TailscaleStatus,
} from "./TailscaleServe.ts";

describe("Tailscale JSON schemas", () => {
  it("decodes the local MagicDNS name and removes no data at the boundary", () => {
    assert.deepEqual(
      S.decodeUnknownSync(TailscaleStatus)({ Self: { DNSName: "cynic.tail.example." } }),
      { Self: { DNSName: "cynic.tail.example.", AllowedIPs: [] } },
    );
  });

  it("decodes an empty Serve config, which Tailscale prints as {}", () => {
    assert.deepEqual(S.decodeUnknownSync(ServeStatus)({}), { Web: {}, Services: {} });
  });
});

describe("Tailscale Service target", () => {
  const target = "http://10.13.37.83:18081/_tailnet/openobserve/";
  const status = S.decodeUnknownSync(ServeStatus)({
    TCP: { "443": { HTTPS: true } },
    Services: {
      "svc:openobserve": {
        TCP: { "443": { HTTPS: true } },
        Web: { "openobserve.tail.example:443": { Handlers: { "/": { Proxy: target } } } },
      },
    },
  });

  it("reads the target that the job's Service proxies to", () => {
    assert.deepEqual(serviceTarget(status, "openobserve"), Option.some(target));
  });

  it("reads none for a job whose Service the host does not serve", () => {
    assert.deepEqual(serviceTarget(status, "forgejo"), Option.none());
  });
});

describe("Service approval", () => {
  const addresses = ["100.101.220.76", "fd7a:115c:a1e0::c12a:dc4d"];
  const status = (allowed: ReadonlyArray<string>) => ({
    Self: { DNSName: "cynic.tail.example.ts.net.", AllowedIPs: allowed },
  });

  it("reads approval from the Service address in the host's own AllowedIPs", () => {
    assert.equal(isApproved(status(["100.99.216.57/32", "100.101.220.76/32"]), addresses), true);
    assert.equal(isApproved(status(["fd7a:115c:a1e0::c12a:dc4d/128"]), addresses), true);
  });

  it("reads no approval while the host routes only its own addresses", () => {
    assert.equal(isApproved(status(["100.99.216.57/32"]), addresses), false);
  });
});

describe("Tailnet route address", () => {
  it("puts the job's name in place of the host's in the MagicDNS name", () => {
    const self = { Self: { DNSName: "cynic.tail.example.ts.net.", AllowedIPs: [] } };
    assert.equal(routeUrl(self, "forgejo"), "https://forgejo.tail.example.ts.net");
  });
});

describe("Port lease of a route made before Services", () => {
  const status = S.decodeUnknownSync(ServeStatus)({
    Web: {
      "cynic.tail.example:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
      "cynic.tail.example:9001": { Handlers: { "/": { Proxy: "http://10.13.37.83:18081/" } } },
    },
  });

  it("reads the port an old output recorded, and none from a new output", () => {
    assert.deepEqual(leasedPort({ id: "x", port: 9001, url: "u" }), Option.some(9001));
    assert.deepEqual(leasedPort({ id: "x", service: "svc:x", url: "u" }), Option.none());
  });

  it("finds whether the host still serves that port", () => {
    assert.equal(servesPort(status, 9001), true);
    assert.equal(servesPort(status, 9002), false);
  });
});

describe("Serve config has one owner at a time", () => {
  const address = "100.64.0.7";

  // A fake `tailscale` that holds each `serve` command for 20 ms and counts those in flight. Two
  // routes reconciled at once with no lock have a serve-config read and write in flight together,
  // so the peak goes above 1. `status --json` is not counted: the approval poll reads the node's
  // status outside the lock on purpose.
  const fakeTailscale = () => {
    let inFlight = 0;
    let peak = 0;
    const answer = (args: ReadonlyArray<string>) => {
      if (args[0] === "status") {
        return JSON.stringify({
          Self: { DNSName: "control.tail.example.", AllowedIPs: [`${address}/32`] },
        });
      }
      if (args.join(" ") === "serve status --json") return "{}";
      return "";
    };
    const spawner = Spawner.make((spawned) => {
      if (!ChildProcess.isStandardCommand(spawned) || spawned.command !== "tailscale") {
        return Effect.die("unexpected spawn in the serve test");
      }
      const args = spawned.args.map((word) =>
        typeof word === "string" ? word : Redacted.value(word),
      );
      const stdout = answer(args);
      const serve = args[0] === "serve";
      return Effect.gen(function* () {
        if (serve) {
          inFlight++;
          peak = Math.max(peak, inFlight);
          yield* Effect.sleep("20 millis");
          inFlight--;
        }
        return Spawner.makeHandle({
          pid: Spawner.ProcessId(1),
          exitCode: Effect.succeed(Spawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: Spawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      });
    });
    return { spawner, peak: () => peak };
  };

  /** The control API doubles: a route's Service is defined, and a delete calls `deleteService`. */
  const layer = (deleteService: (job: string) => Effect.Effect<void>) =>
    TailscaleServeProvider.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            Nomad,
            Nomad.of({
              ...unusedNomad,
              service: () =>
                Effect.succeed([
                  { ServiceName: "traefik", AllocID: "a", Address: "10.0.0.5", Port: 18081 },
                ]),
            }),
          ),
          Layer.succeed(
            TailnetServices,
            TailnetServices.of({
              defineService: () => Effect.succeed({ created: false, addresses: [address] }),
              deleteService,
            }),
          ),
        ),
      ),
    );

  const reconcile = (job: string) =>
    Effect.flatMap(TailscaleServe.Provider, (provider) =>
      provider.reconcile({
        id: job,
        fqn: `tailscale-serve-${job}`,
        instanceId: "1",
        news: { job },
        olds: { job },
        // A route's first reconcile has no output yet; the engine passes undefined there.
        output: undefined as never,
        session: undefined as never,
        bindings: [] as never,
      }),
    );

  const remove = (job: string) =>
    Effect.flatMap(TailscaleServe.Provider, (provider) =>
      provider.delete({
        id: job,
        fqn: `tailscale-serve-${job}`,
        instanceId: "1",
        olds: { job },
        output: undefined as never,
        session: undefined as never,
        bindings: [] as never,
      }),
    );

  const withSpawner = <A, E>(
    effect: Effect.Effect<A, E, Spawner.ChildProcessSpawner>,
    fake: ReturnType<typeof fakeTailscale>,
  ) => Effect.provide(effect, Layer.succeed(Spawner.ChildProcessSpawner, fake.spawner));

  it("runs two routes' serve-config reads and writes one at a time", async () => {
    const fake = fakeTailscale();
    const outputs = await Effect.runPromise(
      withSpawner(
        Effect.all([reconcile("forgejo"), reconcile("openobserve")], {
          concurrency: "unbounded",
        }).pipe(Effect.provide(layer(() => Effect.void))),
        fake,
      ),
    );
    assert.deepEqual(
      outputs.map((output) => output.service),
      ["svc:forgejo", "svc:openobserve"],
    );
    assert.equal(fake.peak(), 1);
  });

  it("runs a delete's serve-config read one at a time with a route's", async () => {
    const fake = fakeTailscale();
    await Effect.runPromise(
      withSpawner(
        Effect.all([reconcile("forgejo"), remove("openobserve")], {
          concurrency: "unbounded",
        }).pipe(Effect.provide(layer(() => Effect.void))),
        fake,
      ),
    );
    assert.equal(fake.peak(), 1);
  });

  it("does not hold the serve-config lock across a delete's control API call", async () => {
    const fake = fakeTailscale();
    // The delete's `deleteService` waits for the gate. A route must still finish while the
    // delete waits, which fails by timeout if the delete holds the lock across that call.
    const program = Effect.flatMap(Deferred.make<void>(), (gate) =>
      Effect.gen(function* () {
        const deleting = yield* Effect.forkChild(remove("openobserve"));
        const routed = yield* reconcile("forgejo").pipe(Effect.timeout("5 seconds"));
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(deleting);
        return routed;
      }).pipe(Effect.provide(layer(() => Deferred.await(gate)))),
    );
    const routed = await Effect.runPromise(withSpawner(program, fake));
    assert.equal(routed.service, "svc:forgejo");
  });
});
