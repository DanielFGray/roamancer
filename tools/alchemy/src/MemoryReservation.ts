/**
 * The memory a release reserves for each service: the service's highest measured use over the
 * last week plus a margin, at most its `memoryMB` (docs/design/memory-reservations.md). The
 * measure is the RSS that Nomad publishes per allocation; the otel collector stores it in
 * OpenObserve, which this module asks.
 */
import { Array as Arr, DateTime, Duration, Effect, Option, Order, Schema as S } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Cartridge from "./Cartridge.ts";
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

/** One line for the release's output: what `job` reserves and why. */
export const describe = (job: string, ceilingMB: number, reservation: Reservation) =>
  Reservation.match(reservation, {
    Measured: ({ reservedMB, peakMB }) =>
      `${job} reserves ${reservedMB} of ${ceilingMB} MB (7-day peak ${peakMB} MB)`,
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
