/**
 * OpenObserve alerts that post to a webhook. A destination is the webhook with its message
 * template, which shares its name; an alert is one rule that sends to a destination. The API
 * facts below were checked on a v1.1.2 server: docs/research/openobserve-alerts.md.
 */
import * as Alchemy from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Effect, Match, Option, Redacted, Schema as S } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { KvKey } from "./Job.ts";
import { Nomad } from "./Nomad.ts";
import { OpenBao } from "./OpenBao.ts";
import {
  locate,
  OpenObserveAccess,
  OpenObserveError,
  type OpenObserveServer,
  signedIn,
} from "./OpenObserve.ts";
import type { RegistrationRetry } from "./ServiceRegistration.ts";

// OpenObserve refuses `/`, `:`, `#`, `?`, `%`, `&`, quotes and whitespace in these names, and
// sends an alert's name into the JSON of its message without escaping it.
const AlertName = S.String.check(S.isPattern(/^[a-z0-9_]{1,63}$/));
const Minutes = S.Int.check(S.isGreaterThan(0));

/**
 * A webhook that alerts post to. `body` is the message template: the request body as it is
 * sent, after OpenObserve fills in `{alert_name}`, `{rows}` and its other variables. The token
 * goes in an `Authorization: Bearer` header.
 */
export const AlertDestination = S.Struct({
  name: AlertName,
  url: S.String.check(S.isPattern(/^https:\/\/[^/\s]+\/\S*$/)),
  token: KvKey,
  body: S.NonEmptyString,
});
export type AlertDestination = typeof AlertDestination.Type;

/**
 * What an alert evaluates over its period. A PromQL rule fires when any series meets
 * `operator value` at any step; a SQL rule fires when the query returns a row, so the
 * condition goes in its `HAVING` clause.
 */
const AlertQuery = S.Union([
  S.TaggedStruct("PromQL", {
    promql: S.NonEmptyString,
    operator: S.Literals([">=", ">", "<=", "<", "=", "!="]),
    value: S.Finite,
  }),
  S.TaggedStruct("Sql", { sql: S.NonEmptyString }),
]);

/**
 * One alert. It runs every `every` minutes over the last `period` minutes, and after a message
 * sends none for `silence` minutes. `row` renders each result row into `{rows}`, such as
 * `{service_name}: {errors} errors`. OpenObserve refuses an alert whose stream holds no data yet.
 */
export const AlertRule = S.Struct({
  name: AlertName,
  description: S.String,
  destination: AlertName,
  stream: S.Struct({ type: S.Literals(["logs", "metrics", "traces"]), name: S.NonEmptyString }),
  query: AlertQuery,
  period: Minutes,
  every: Minutes,
  silence: Minutes,
  row: S.String,
});
export type AlertRule = typeof AlertRule.Type;

export const OpenObserveDestinationProps = S.Struct({
  ...OpenObserveAccess.fields,
  destination: AlertDestination,
});
export type OpenObserveDestinationProps = typeof OpenObserveDestinationProps.Type;
export type DestinationAttributes = { readonly name: string };

export interface OpenObserveDestination extends Alchemy.Resource<
  "OpenObserve.Destination",
  OpenObserveDestinationProps,
  DestinationAttributes
> {}
export const OpenObserveDestination =
  Alchemy.Resource<OpenObserveDestination>("OpenObserve.Destination");

export const OpenObserveAlertProps = S.Struct({ ...OpenObserveAccess.fields, rule: AlertRule });
export type OpenObserveAlertProps = typeof OpenObserveAlertProps.Type;
export type AlertAttributes = { readonly alertId: string };

export interface OpenObserveAlert extends Alchemy.Resource<
  "OpenObserve.Alert",
  OpenObserveAlertProps,
  AlertAttributes
> {}
export const OpenObserveAlert = Alchemy.Resource<OpenObserveAlert>("OpenObserve.Alert");

// A plan looks once and briefly, as the dashboard plan does: waiting for OpenObserve, or
// failing the plan, would block the deploy that repairs it. The deploy's reconcile waits.
const planRetry: RegistrationRetry = { times: 0, spacing: "0 seconds" };

/**
 * The destination's token lives only in OpenBao; OpenObserve keeps the header in clear and
 * returns it, so a plan compares it and shows a rotated token as an update.
 */
export const OpenObserveDestinationProvider = () =>
  Provider.effect(
    OpenObserveDestination,
    Effect.gen(function* () {
      const connect = yield* connector;
      const openBao = yield* OpenBao;
      const sent = (props: OpenObserveDestinationProps, retry?: RegistrationRetry) =>
        Effect.all({
          client: connect(props, retry),
          token: destinationToken(openBao, props.destination),
        });

      return OpenObserveDestination.Provider.of({
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, output }) {
          if (!isResolved(news) || output === undefined) return undefined;
          const unchanged = yield* sent(news, planRetry).pipe(
            Effect.flatMap(({ client, token }) =>
              destinationIsUnchanged(client, news.destination, token),
            ),
            Effect.orElseSucceed(() => false),
          );
          return unchanged ? undefined : { action: "update" as const };
        }),
        reconcile: Effect.fn(function* ({ news }) {
          const { client, token } = yield* sent(news);
          return yield* saveDestination(client, news.destination, token);
        }),
        read: Effect.fn(function* ({ olds, output }) {
          if (output === undefined) return undefined;
          const client = yield* connect(olds);
          const live = yield* client.getDestination(output.name);
          return Option.isSome(live) ? output : undefined;
        }),
        delete: Effect.fn(function* ({ olds, output }) {
          yield* removeDestination(yield* connect(olds), output.name);
        }),
      });
    }),
  );

/**
 * OpenObserve gives each alert an ID and lets two alerts share a name, so a run that failed
 * after its create leaves a copy that would post twice. Each deploy keeps one alert of the
 * rule's name, the stored one when it is there, and deletes the others.
 */
export const OpenObserveAlertProvider = () =>
  Provider.effect(
    OpenObserveAlert,
    Effect.gen(function* () {
      const connect = yield* connector;

      return OpenObserveAlert.Provider.of({
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, output }) {
          if (!isResolved(news) || output === undefined) return undefined;
          const unchanged = yield* connect(news, planRetry).pipe(
            Effect.flatMap((client) => alertIsUnchanged(client, output.alertId, news.rule)),
            Effect.orElseSucceed(() => false),
          );
          return unchanged ? undefined : { action: "update" as const };
        }),
        reconcile: Effect.fn(function* ({ news, output }) {
          const client = yield* connect(news);
          return yield* saveAlert(client, Option.fromNullishOr(output), news.rule);
        }),
        read: Effect.fn(function* ({ olds, output }) {
          if (output === undefined) return undefined;
          const client = yield* connect(olds);
          const live = yield* client.getAlert(output.alertId);
          return Option.isSome(live) ? output : undefined;
        }),
        delete: Effect.fn(function* ({ olds, output }) {
          const client = yield* connect(olds);
          const named = yield* client.alertsNamed(olds.rule.name);
          yield* Effect.forEach(Arr.dedupe([output.alertId, ...named]), client.removeAlert, {
            discard: true,
          });
        }),
      });
    }),
  );

/** Write the destination's template under its name, then the destination, which names it. */
export const saveDestination = Effect.fn("OpenObserveDestination.save")(function* (
  client: AlertClient,
  destination: AlertDestination,
  token: Redacted.Redacted<string>,
) {
  yield* client.saveTemplate(destination.name, destination.body);
  yield* client.saveDestination(destinationBody(destination, token));
  return { name: destination.name } satisfies DestinationAttributes;
});

/** Delete destination `name`, then its template: OpenObserve refuses the template first. */
export const removeDestination = Effect.fn("OpenObserveDestination.remove")(function* (
  client: AlertClient,
  name: string,
) {
  yield* client.removeDestination(name);
  yield* client.removeTemplate(name);
});

/**
 * Write `rule` over one alert of its name and delete any other: the stored alert when
 * OpenObserve still holds it, else the first it lists. Create it when there is none.
 */
export const saveAlert = Effect.fn("OpenObserveAlert.save")(function* (
  client: AlertClient,
  stored: Option.Option<AlertAttributes>,
  rule: AlertRule,
) {
  const named = yield* client.alertsNamed(rule.name);
  const kept = Option.orElse(
    Option.filter(
      Option.map(stored, (attributes) => attributes.alertId),
      (id) => named.includes(id),
    ),
    () => Arr.head(named),
  );
  yield* Effect.forEach(
    named.filter((id) => !Option.contains(kept, id)),
    client.removeAlert,
    { discard: true },
  );
  return yield* Option.match(kept, {
    onNone: () => client.createAlert(rule),
    onSome: (alertId) => client.updateAlert(alertId, rule).pipe(Effect.as({ alertId })),
  });
});

/** True while OpenObserve holds alert `alertId` as `rule` sets it, read within 10 seconds. */
export const alertIsUnchanged = (client: AlertClient, alertId: string, rule: AlertRule) =>
  client.getAlert(alertId).pipe(
    Effect.timeout("10 seconds"),
    Effect.map(Option.exists((live) => sameRule(live, rule))),
    Effect.orElseSucceed(() => false),
  );

/**
 * True while OpenObserve holds the destination and its template as `destination` sets them,
 * with `token` in its header, read within 10 seconds.
 */
export const destinationIsUnchanged = (
  client: AlertClient,
  destination: AlertDestination,
  token: Redacted.Redacted<string>,
) =>
  Effect.all([client.getDestination(destination.name), client.getTemplate(destination.name)]).pipe(
    Effect.timeout("10 seconds"),
    Effect.map(([live, template]) => {
      const expected = destinationBody(destination, token);
      return (
        Option.exists(
          live,
          (current) =>
            current.url === expected.url &&
            current.method === expected.method &&
            current.template === expected.template &&
            current.headers["Authorization"] === expected.headers.Authorization,
        ) && Option.exists(template, (current) => current.body === destination.body)
      );
    }),
    Effect.orElseSucceed(() => false),
  );

/** The destination's create and update body. It holds the token, so it never reaches a log. */
const destinationBody = (destination: AlertDestination, token: Redacted.Redacted<string>) => ({
  name: destination.name,
  type: "http" as const,
  url: destination.url,
  method: "post" as const,
  headers: { Authorization: `Bearer ${Redacted.value(token)}` },
  template: destination.name,
  skip_tls_verify: false,
});

/** The alert's create and update body. The template has the destination's name. */
export const alertBody = (rule: AlertRule) => ({
  name: rule.name,
  description: rule.description,
  stream_type: rule.stream.type,
  stream_name: rule.stream.name,
  is_real_time: false,
  enabled: true,
  query_condition: Match.valueTags(rule.query, {
    PromQL: ({ promql, operator, value }) => ({
      type: "promql" as const,
      promql,
      promql_condition: { column: "value", operator, value },
    }),
    Sql: ({ sql }) => ({ type: "sql" as const, sql }),
  }),
  // OpenObserve takes all three durations in minutes here.
  trigger_condition: {
    period: rule.period,
    operator: ">=",
    threshold: 1,
    frequency: rule.every,
    frequency_type: "minutes",
    silence: rule.silence,
  },
  destinations: [rule.destination],
  template: rule.destination,
  row_template: rule.row,
});

/** The fields of a saved alert that `alertBody` sets, as OpenObserve returns them. */
const LiveAlert = S.Struct({
  name: S.String,
  description: S.String,
  stream_type: S.String,
  stream_name: S.String,
  is_real_time: S.Boolean,
  enabled: S.Boolean,
  query_condition: S.Struct({
    type: S.String,
    promql: S.NullOr(S.String),
    sql: S.NullOr(S.String),
    promql_condition: S.NullOr(S.Struct({ operator: S.String, value: S.Finite })),
  }),
  trigger_condition: S.Struct({
    period: S.Finite,
    operator: S.String,
    threshold: S.Finite,
    frequency: S.Finite,
    frequency_type: S.String,
    silence: S.Finite,
  }),
  destinations: S.Array(S.String),
  template: S.NullOr(S.String),
  row_template: S.NullOr(S.String),
});
type LiveAlert = typeof LiveAlert.Type;

const sameRule = (live: LiveAlert, rule: AlertRule) => {
  const expected = alertBody(rule);
  const query = expected.query_condition;
  const condition = live.query_condition;
  const sameQuery =
    condition.type === query.type &&
    (query.type === "promql"
      ? condition.promql === query.promql &&
        condition.promql_condition?.operator === query.promql_condition.operator &&
        condition.promql_condition?.value === query.promql_condition.value
      : condition.sql === query.sql);
  return (
    sameQuery &&
    live.name === expected.name &&
    live.description === expected.description &&
    live.stream_type === expected.stream_type &&
    live.stream_name === expected.stream_name &&
    live.is_real_time === expected.is_real_time &&
    live.enabled === expected.enabled &&
    live.trigger_condition.period === expected.trigger_condition.period &&
    live.trigger_condition.operator === expected.trigger_condition.operator &&
    live.trigger_condition.threshold === expected.trigger_condition.threshold &&
    live.trigger_condition.frequency === expected.trigger_condition.frequency &&
    live.trigger_condition.frequency_type === expected.trigger_condition.frequency_type &&
    live.trigger_condition.silence === expected.trigger_condition.silence &&
    sameNames(live.destinations, expected.destinations) &&
    live.template === expected.template &&
    live.row_template === expected.row_template
  );
};

const sameNames = Arr.makeEquivalence<string>((a, b) => a === b);

/**
 * The destination's token. OpenObserve skips a header whose value is empty, so an empty token
 * would make every message go out unsigned and fail.
 */
const destinationToken = (openBao: OpenBao["Service"], destination: AlertDestination) =>
  openBao.readKv(destination.token.path, destination.token.key).pipe(
    Effect.filterOrFail(
      (token) => Redacted.value(token).trim() !== "",
      () => new OpenObserveError({ operation: "read destination token", target: destination.name }),
    ),
  );

/** Signs in to the server that props name, with the provider's own Nomad, OpenBao and HTTP. */
const connector = Effect.gen(function* () {
  const nomad = yield* Nomad;
  const openBao = yield* OpenBao;
  const http = yield* HttpClient.HttpClient;
  return (access: OpenObserveAccess, retry?: RegistrationRetry) =>
    locate(access, retry).pipe(
      Effect.provideService(Nomad, nomad),
      Effect.provideService(OpenBao, openBao),
      Effect.map((server) => alertClient(http, server)),
    );
});

export type AlertClient = ReturnType<typeof alertClient>;

// OpenObserve's open-source build has the one organization; alerts live in its default folder.
const organization = "default";
const templates = `/api/${organization}/alerts/templates`;
const destinations = `/api/${organization}/alerts/destinations`;
const alerts = `/api/v2/${organization}/alerts`;

const LiveDestination = S.Struct({
  url: S.String,
  method: S.String,
  headers: S.Record(S.String, S.String),
  template: S.NullOr(S.String),
});
const LiveTemplate = S.Struct({ body: S.String });
/** What a template, destination or alert write sends. */
type SentBody =
  | { readonly name: string; readonly type: "http"; readonly kind: "custom"; readonly body: string }
  | ReturnType<typeof destinationBody>
  | ReturnType<typeof alertBody>;
const Created = S.Struct({ id: S.String });
const Named = S.Struct({ list: S.Array(S.Struct({ alert_id: S.String, name: S.String })) });

/** The template, destination and alert API of one OpenObserve server, as one service account. */
export const alertClient = (http: HttpClient.HttpClient, server: OpenObserveServer) => {
  const client = signedIn(http, server);
  const failure = (operation: string, target: string) => () =>
    new OpenObserveError({ operation, target });
  const execute = (
    operation: string,
    target: string,
    request: HttpClientRequest.HttpClientRequest,
  ) => client.execute(request).pipe(Effect.mapError(failure(operation, target)));
  const ok =
    (operation: string, target: string) => (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.filterStatusOk(response).pipe(
        Effect.asVoid,
        Effect.mapError(failure(operation, target)),
      );
  const json = (request: HttpClientRequest.HttpClientRequest, body: SentBody) =>
    HttpClientRequest.bodyJsonUnsafe(request, body);
  /** None for a 404, else the body decoded as `schema`. */
  const find =
    <A>(schema: S.Codec<A>, operation: string, target: string) =>
    (response: HttpClientResponse.HttpClientResponse) =>
      response.status === 404
        ? Effect.succeed(Option.none<A>())
        : HttpClientResponse.filterStatusOk(response).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
            Effect.map(Option.some),
            Effect.mapError(failure(operation, target)),
          );
  /** Templates and destinations are keyed by name: PUT answers 404 for one not yet created. */
  const upsert = (operation: string, path: string, name: string, body: SentBody) =>
    execute(operation, name, json(HttpClientRequest.put(`${path}/${name}`), body)).pipe(
      Effect.flatMap((response) =>
        response.status === 404
          ? execute(operation, name, json(HttpClientRequest.post(path), body)).pipe(
              Effect.flatMap(ok(operation, name)),
            )
          : ok(operation, name)(response),
      ),
    );
  /** Delete one object; one already gone counts as deleted. */
  const remove = (operation: string, path: string, target: string) =>
    execute(operation, target, HttpClientRequest.delete(path)).pipe(
      Effect.flatMap((response) =>
        response.status === 404 ? Effect.void : ok(operation, target)(response),
      ),
    );

  return {
    saveTemplate: (name: string, body: string) =>
      upsert("save template", templates, name, { name, type: "http", kind: "custom", body }),
    getTemplate: (name: string) =>
      execute("read template", name, HttpClientRequest.get(`${templates}/${name}`)).pipe(
        Effect.flatMap(find(LiveTemplate, "read template", name)),
      ),
    removeTemplate: (name: string) => remove("delete template", `${templates}/${name}`, name),
    saveDestination: (body: ReturnType<typeof destinationBody>) =>
      upsert("save destination", destinations, body.name, body),
    getDestination: (name: string) =>
      execute("read destination", name, HttpClientRequest.get(`${destinations}/${name}`)).pipe(
        Effect.flatMap(find(LiveDestination, "read destination", name)),
      ),
    removeDestination: (name: string) =>
      remove("delete destination", `${destinations}/${name}`, name),
    /** The IDs of every alert named exactly `name`; the API matches a substring. */
    alertsNamed: (name: string) =>
      execute(
        "list alerts",
        name,
        HttpClientRequest.get(alerts).pipe(
          HttpClientRequest.setUrlParams({ folder: "default", alert_name_substring: name }),
        ),
      ).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Named)),
        Effect.map((body) =>
          body.list.filter((alert) => alert.name === name).map((a) => a.alert_id),
        ),
        Effect.mapError(failure("list alerts", name)),
      ),
    getAlert: (alertId: string) =>
      execute("read alert", alertId, HttpClientRequest.get(`${alerts}/${alertId}`)).pipe(
        Effect.flatMap(find(LiveAlert, "read alert", alertId)),
      ),
    createAlert: (rule: AlertRule) =>
      execute(
        "create alert",
        rule.name,
        json(
          HttpClientRequest.post(alerts).pipe(HttpClientRequest.setUrlParam("folder", "default")),
          alertBody(rule),
        ),
      ).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Created)),
        Effect.map((body) => ({ alertId: body.id })),
        Effect.mapError(failure("create alert", rule.name)),
      ),
    updateAlert: (alertId: string, rule: AlertRule) =>
      execute(
        "update alert",
        rule.name,
        json(HttpClientRequest.put(`${alerts}/${alertId}`), alertBody(rule)),
      ).pipe(Effect.flatMap(ok("update alert", rule.name))),
    removeAlert: (alertId: string) => remove("delete alert", `${alerts}/${alertId}`, alertId),
  };
};
