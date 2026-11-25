/**
 * The memory a job reserves: its highest measured use over the last week plus a margin, at most
 * its `memoryMB` (docs/design/memory-reservations.md). A release measures each service; a
 * platform deploy measures each job and keeps the reservation Nomad holds unless the measure
 * moved past {@link settleBand}. The measure is the RSS that Nomad publishes per allocation; the
 * otel collector stores it in OpenObserve, which this module asks.
 */
import {
  Array as Arr,
  Console,
  DateTime,
  Duration,
  Effect,
  Option,
  Order,
  Schema as S,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Cartridge from "./Cartridge.ts";
import { serverTaskName } from "./Job.ts";
import { Nomad, type JobSnapshot } from "./Nomad.ts";
import { locate, OpenObserveError, signedIn } from "./OpenObserve.ts";
import * as Package from "./Package.ts";

/** The highest RSS of a job's allocations in the window, and how many hours in it have samples. */
export interface MemoryHistory {
  readonly peakBytes: number;
  readonly hours: number;
}

export const Reservation = S.TaggedUnion({
  // Derived from the job's history.
  Measured: { reservedMB: S.Number, peakMB: S.Number },
  // What Nomad holds for the job, because the measure stayed within the band or could not be used.
  Kept: { reservedMB: S.Number, reason: S.String },
  // The whole of `memoryMB`, because the history could not be used.
  Ceiling: { reason: S.String },
});
export type Reservation = typeof Reservation.Type;

/** The span of history a reservation reads. */
export const window = Duration.days(7);
/** A job with fewer sampled hours than this reserves its whole `memoryMB`: its peak is not known yet. */
export const minimumHours = 24;
const margin = 1.25;
const stepMB = 32;

/** The reservation of a job whose `memoryMB` is `ceilingMB`, from its history. */
export const reservationFor = (
  ceilingMB: number,
  history: Option.Option<MemoryHistory>,
): Reservation =>
  Option.match(history, {
    onNone: () => Reservation.cases.Ceiling.make({ reason: "no samples in the last 7 days" }),
    onSome: ({ peakBytes, hours }) => {
      if (hours < minimumHours) {
        return Reservation.cases.Ceiling.make({
          reason: `samples in only ${hours} hours of the last 7 days; ${minimumHours} needed`,
        });
      }
      const peakMB = Math.ceil(peakBytes / 1024 / 1024);
      const padded = Math.ceil((peakMB * margin) / stepMB) * stepMB;
      return Reservation.cases.Measured.make({
        reservedMB: Math.min(Math.max(padded, stepMB), ceilingMB),
        peakMB,
      });
    },
  });

/**
 * A reservation moves only when the measured one differs from the one Nomad holds by more than
 * this share of it, and by more than one step. A reservation is part of the job spec, so each
 * move restarts the job; the band keeps a deploy made for another reason from restarting a job
 * whose peak barely moved. Above the band the peak has outgrown the held reservation.
 */
export const settleBand = 0.25;

/**
 * The reservation a job keeps, given the one Nomad holds for it (`held`) and a fresh
 * `measured` one. A job Nomad holds none for takes the measure. Otherwise the held one stays
 * while the measure lies within {@link settleBand} of it or could not be used, at most the
 * job's `memoryMB`.
 */
export const settle = (
  ceilingMB: number,
  held: Option.Option<number>,
  measured: Reservation,
): Reservation =>
  Option.match(held, {
    onNone: () => measured,
    onSome: (heldMB) => {
      const reservedMB = Math.min(heldMB, ceilingMB);
      return Reservation.match(measured, {
        Measured: (fresh) =>
          Math.abs(fresh.reservedMB - reservedMB) <= Math.max(reservedMB * settleBand, stepMB)
            ? Reservation.cases.Kept.make({
                reservedMB,
                reason: `7-day peak ${fresh.peakMB} MB, which would reserve ${fresh.reservedMB} MB`,
              })
            : fresh,
        Kept: (kept) => kept,
        Ceiling: ({ reason }) => Reservation.cases.Kept.make({ reservedMB, reason }),
      });
    },
  });

/** The MB a reservation sets aside for a job whose `memoryMB` is `ceilingMB`. */
export const reservedOf = (ceilingMB: number, reservation: Reservation) =>
  Reservation.match(reservation, {
    Measured: ({ reservedMB }) => reservedMB,
    Kept: ({ reservedMB }) => reservedMB,
    Ceiling: () => ceilingMB,
  });

/**
 * The reservation `history` gives a job whose `memoryMB` is `ceilingMB`. A history that
 * cannot be read costs only memory: the job reserves all of its memoryMB, as every job did
 * before reservations were measured.
 */
export const measure = <E extends { readonly message: string }, R>(
  ceilingMB: number,
  history: Effect.Effect<Option.Option<MemoryHistory>, E, R>,
) =>
  history.pipe(
    Effect.map((found) => reservationFor(ceilingMB, found)),
    Effect.catch((error) =>
      Effect.succeed(Reservation.cases.Ceiling.make({ reason: error.message })),
    ),
  );

/**
 * The reservation Nomad holds for a registered job: its server task's `MemoryMB` when the task
 * may grow past it. A task without `MemoryMaxMB` reserves all its memory, which is no
 * reservation (`taskResources` in Job.ts).
 */
export const registered = (snapshot: JobSnapshot): Option.Option<number> =>
  Option.fromNullishOr(
    snapshot.TaskGroups.flatMap((group) => group.Tasks).find((task) => task.Name === serverTaskName)
      ?.Resources,
  ).pipe(
    Option.filter((resources) => (resources.MemoryMaxMB ?? 0) > 0),
    Option.flatMapNullishOr((resources) => resources.MemoryMB),
  );

/** A job as a reservation sees it. */
export interface ReservedJob {
  readonly name: string;
  readonly memoryMB: number;
}

/**
 * The reservations a run of a platform cartridge sets, by job name: what `source` gives each
 * job, settled against what Nomad holds for it. The cartridge is checked in, so it cannot hold
 * numbers measured on this host; the runner sends these to the Alchemy child
 * (`Cartridge.reservedMemorySetting`). A job that reserves all its memoryMB is left out, so it
 * renders as it did before reservations existed. Prints one line per job for the run's output.
 */
export const platformReservations = <R>(
  cartridge: Cartridge.Cartridge,
  source: (job: ReservedJob) => Effect.Effect<Reservation, never, R>,
) =>
  Effect.gen(function* () {
    const nomad = yield* Nomad;
    const settled = yield* Effect.forEach(Cartridge.declaredJobs(cartridge), ({ job }) =>
      Effect.gen(function* () {
        const held = Option.flatMap(yield* nomad.job(job.name), registered);
        const reservation = settle(job.memoryMB, held, yield* source(job));
        yield* Console.log(describe(job.name, job.memoryMB, reservation));
        return { name: job.name, reservedMB: reservedOf(job.memoryMB, reservation), job };
      }),
    );
    return Object.fromEntries(
      settled
        .filter(({ reservedMB, job }) => reservedMB < job.memoryMB)
        .map(({ name, reservedMB }) => [name, reservedMB]),
    );
  });

/** A plan's source: the job's measured history. */
export const measured = (job: ReservedJob) => measure(job.memoryMB, history(job.name));

/**
 * The source of a deploy that follows no plan, such as the Postgres upgrade's: it measures
 * nothing, so each job keeps what Nomad holds.
 */
export const unmeasured = (_job: ReservedJob) =>
  Effect.succeed(
    Reservation.cases.Ceiling.make({ reason: "a deploy without a plan measures nothing" }),
  );

/** One line for a plan's output: what `job` reserves and why. */
export const describe = (job: string, ceilingMB: number, reservation: Reservation) =>
  Reservation.match(reservation, {
    Measured: ({ reservedMB, peakMB }) =>
      `${job} reserves ${reservedMB} of ${ceilingMB} MB (7-day peak ${peakMB} MB)`,
    Kept: ({ reservedMB, reason }) =>
      `${job} keeps its reservation of ${reservedMB} of ${ceilingMB} MB (${reason})`,
    Ceiling: ({ reason }) => `${job} reserves all ${ceilingMB} MB: ${reason}`,
  });

/**
 * The memory history of the Nomad job `job` over the last {@link window}, none when OpenObserve
 * holds no sample of it. Signs in with the platform observability cartridge's dashboard
 * account.
 */
export const history = Effect.fn("MemoryReservation.history")(function* (job: string) {
  const observability = yield* Cartridge.findPlatform(Package.root, observabilityStage);
  const access = yield* Option.match(
    Option.flatMapNullishOr(observability, (cartridge) => cartridge.dashboards),
    {
      onNone: () =>
        Effect.fail(
          new OpenObserveError({ operation: "find the account", target: observabilityStage }),
        ),
      onSome: Effect.succeed,
    },
  );
  // A release waits for nothing here: an absent OpenObserve means a full reservation.
  const server = yield* locate(access, { times: 0, spacing: "0 seconds" });
  return yield* query(signedIn(yield* HttpClient.HttpClient, server), job, yield* DateTime.now);
});

/** Ask OpenObserve, through `http`, for the hourly peaks of `job` in the window before `now`. */
export const query = Effect.fn("MemoryReservation.query")(function* (
  http: HttpClient.HttpClient,
  job: string,
  now: DateTime.Utc,
) {
  const request = HttpClientRequest.get(`/api/${organization}/prometheus/api/v1/query_range`).pipe(
    HttpClientRequest.setUrlParams({
      query: `max(max_over_time(nomad_client_allocs_memory_rss{exported_job="${job}"}[1h]))`,
      start: String(epochSeconds(DateTime.subtractDuration(now, window))),
      end: String(epochSeconds(now)),
      step: "3600",
    }),
  );
  const body = yield* http.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(RangeResponse)),
    Effect.timeout("20 seconds"),
    Effect.mapError(() => new OpenObserveError({ operation: "memory query", target: job })),
  );
  const samples = body.data.result.flatMap((series) => series.values);
  return Arr.match(samples, {
    onEmpty: () => Option.none<MemoryHistory>(),
    onNonEmpty: (found) =>
      Option.some({
        peakBytes: Arr.max(
          Arr.map(found, ([, bytes]) => bytes),
          Order.Number,
        ),
        // One point per hour; a series per allocation repeats an hour two allocations shared.
        hours: Arr.dedupe(Arr.map(found, ([seconds]) => seconds)).length,
      }),
  });
});

const observabilityStage = "platform-observability";
// The otel collector writes to OpenObserve's default organization
// (platform/observability/cartridge.json).
const organization = "default";

const epochSeconds = (time: DateTime.Utc) => Math.floor(DateTime.toEpochMillis(time) / 1000);

/** A Prometheus range query's answer: per series, [unix seconds, value] pairs. */
const RangeResponse = S.Struct({
  data: S.Struct({
    result: S.Array(S.Struct({ values: S.Array(S.Tuple([S.Number, S.FiniteFromString])) })),
  }),
});
