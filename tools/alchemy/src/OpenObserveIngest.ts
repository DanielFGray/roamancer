/**
 * OpenObserve ingest functions: VRL programs that rewrite each record of one stream before
 * OpenObserve stores it. v1.1.2 has no list of functions on a stream; a function runs only as a
 * node of a realtime pipeline, and a stream may have one realtime pipeline. So one resource owns
 * a stream's functions and its pipeline, which chains the functions in the order declared and
 * writes the result back to the same stream. The API facts below were checked on a v1.1.2 server.
 */
import * as Alchemy from "alchemy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Effect, Option, Schema as S } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  connectorTo,
  OpenObserveAccess,
  OpenObserveError,
  type OpenObserveServer,
  planRetry,
  signedIn,
} from "./OpenObserve.ts";

// OpenObserve folds names to lower case and keeps a function's name for the whole organization.
const Name = S.String.check(S.isPattern(/^[a-z0-9_]{1,63}$/));

export const IngestStream = S.Struct({
  type: S.Literals(["logs", "metrics", "traces"]),
  name: Name,
});
export type IngestStream = typeof IngestStream.Type;

/** One VRL program. It receives each record as `.` and ends with the record it returns. */
export const IngestFunction = S.Struct({ name: Name, vrl: S.NonEmptyString });
export type IngestFunction = typeof IngestFunction.Type;

/** The functions of one stream, in the order each record passes through them. */
export const OpenObserveIngestProps = S.Struct({
  ...OpenObserveAccess.fields,
  stream: IngestStream,
  functions: S.NonEmptyArray(IngestFunction),
});
export type OpenObserveIngestProps = typeof OpenObserveIngestProps.Type;

/** OpenObserve's ID for the pipeline, and the names of the functions the last deploy saved. */
export type IngestAttributes = {
  readonly pipelineId: string;
  readonly functions: ReadonlyArray<string>;
};

export interface OpenObserveIngest extends Alchemy.Resource<
  "OpenObserve.Ingest",
  OpenObserveIngestProps,
  IngestAttributes
> {}
export const OpenObserveIngest = Alchemy.Resource<OpenObserveIngest>("OpenObserve.Ingest");

/** The name of the pipeline that runs a stream's functions. */
export const pipelineName = (stream: IngestStream) => `ingest_${stream.type}_${stream.name}`;

/**
 * OpenObserve keeps functions and pipelines outside Alchemy's reach, so a plan reads both and
 * shows a hand edit, or data OpenObserve lost, as an update.
 */
export const OpenObserveIngestProvider = () =>
  Provider.effect(
    OpenObserveIngest,
    Effect.gen(function* () {
      const connect = yield* connectorTo(ingestClient);

      return OpenObserveIngest.Provider.of({
        list: () => Effect.succeed([]),
        diff: Effect.fn(function* ({ news, output }) {
          if (!isResolved(news) || output === undefined) return undefined;
          const unchanged = yield* connect(news, planRetry).pipe(
            Effect.flatMap((client) => ingestIsUnchanged(client, news)),
            Effect.orElseSucceed(() => false),
          );
          return unchanged ? undefined : { action: "update" as const };
        }),
        reconcile: Effect.fn(function* ({ news, output }) {
          const client = yield* connect(news);
          return yield* saveIngest(client, Option.fromNullishOr(output), news);
        }),
        read: Effect.fn(function* ({ olds, output }) {
          if (output === undefined) return undefined;
          const client = yield* connect(olds);
          const pipelines = yield* client.pipelines;
          return pipelines.some((pipeline) => pipeline.pipeline_id === output.pipelineId)
            ? output
            : undefined;
        }),
        delete: Effect.fn(function* ({ olds, output }) {
          yield* removeIngest(yield* connect(olds), output);
        }),
      });
    }),
  );

/**
 * Save the functions, then the pipeline that names them: OpenObserve refuses a pipeline whose
 * function is missing. The stream's pipeline is found by name, so a deploy repairs one whose
 * ID the state lost. A function the last deploy saved and `props` no longer lists is deleted
 * last, after the pipeline stops naming it.
 */
export const saveIngest = Effect.fn("OpenObserveIngest.save")(function* (
  client: IngestClient,
  stored: Option.Option<IngestAttributes>,
  props: OpenObserveIngestProps,
) {
  yield* Effect.forEach(props.functions, client.saveFunction, { discard: true });
  const live = Arr.findFirst(
    yield* client.pipelines,
    (pipeline) => pipeline.name === pipelineName(props.stream),
  );
  const body = pipelineBody(props);
  const pipelineId = yield* Option.match(live, {
    onNone: () => client.createPipeline(body),
    onSome: (pipeline) =>
      client.updatePipeline(pipeline, body).pipe(Effect.as(pipeline.pipeline_id)),
  });
  const kept = props.functions.map((fn) => fn.name);
  yield* Effect.forEach(
    Option.match(stored, { onNone: () => [], onSome: (attributes) => attributes.functions }).filter(
      (name) => !kept.includes(name),
    ),
    client.removeFunction,
    { discard: true },
  );
  return { pipelineId, functions: kept } satisfies IngestAttributes;
});

/** Delete the pipeline, then its functions: OpenObserve refuses a function a pipeline names. */
export const removeIngest = Effect.fn("OpenObserveIngest.remove")(function* (
  client: IngestClient,
  stored: IngestAttributes,
) {
  yield* client.removePipeline(stored.pipelineId);
  yield* Effect.forEach(stored.functions, client.removeFunction, { discard: true });
});

/**
 * True while OpenObserve holds each function with the VRL `props` sets, and an enabled pipeline
 * that chains them in order, read within 10 seconds. OpenObserve drops a function's trailing
 * whitespace, so the comparison ignores it.
 */
export const ingestIsUnchanged = (client: IngestClient, props: OpenObserveIngestProps) =>
  Effect.all([client.functions, client.pipelines]).pipe(
    Effect.timeout("10 seconds"),
    Effect.map(([functions, pipelines]) => {
      const sameFunctions = props.functions.every((fn) =>
        functions.some(
          (live) => live.name === fn.name && live.function.trimEnd() === fn.vrl.trimEnd(),
        ),
      );
      const pipeline = pipelines.find((live) => live.name === pipelineName(props.stream));
      return sameFunctions && pipeline !== undefined && sameChain(pipeline, props);
    }),
    Effect.orElseSucceed(() => false),
  );

/** The pipeline's create and update body: stream, then each function in order, then the stream. */
export const pipelineBody = (props: OpenObserveIngestProps) => {
  const stream = {
    stream_name: props.stream.name,
    stream_type: props.stream.type,
    org_id: "default",
  };
  const steps = [
    { id: "input", io_type: "input", data: { node_type: "stream", ...stream } },
    ...props.functions.map((fn, index) => ({
      id: `function-${index}`,
      io_type: "default",
      data: { node_type: "function", name: fn.name, after_flatten: false, num_args: 0 },
    })),
    { id: "output", io_type: "output", data: { node_type: "stream", ...stream } },
  ];
  return {
    name: pipelineName(props.stream),
    description: "Ingest functions of a cartridge",
    enabled: true,
    source: { source_type: "realtime", ...stream },
    nodes: steps.map((step, index) => ({
      ...step,
      type: step.io_type,
      position: { x: 200 * index, y: 0 },
    })),
    edges: Arr.zip(steps, Arr.drop(steps, 1)).map(([from, to], index) => ({
      id: `edge-${index}`,
      source: from.id,
      target: to.id,
    })),
    org: "default",
  };
};

/** One line per node on the path from the input node along the edges. */
const chain = (pipeline: {
  readonly nodes: ReadonlyArray<LiveNode>;
  readonly edges: ReadonlyArray<{ readonly source: string; readonly target: string }>;
}) => {
  const lines: Array<string> = [];
  let node = pipeline.nodes.find((candidate) => candidate.io_type === "input");
  while (node !== undefined && lines.length <= pipeline.nodes.length) {
    const { data } = node;
    lines.push(
      data.node_type === "function"
        ? `function ${data.name}`
        : `${data.node_type} ${data.stream_type}/${data.stream_name}`,
    );
    const id = node.id;
    const next = pipeline.edges.find((edge) => edge.source === id)?.target;
    node = pipeline.nodes.find((candidate) => candidate.id === next);
  }
  return lines;
};

const sameChain = (live: LivePipeline, props: OpenObserveIngestProps) =>
  live.enabled &&
  Arr.makeEquivalence<string>((a, b) => a === b)(chain(live), chain(pipelineBody(props)));

const LiveNode = S.Struct({
  id: S.String,
  io_type: S.String,
  data: S.Struct({
    node_type: S.String,
    name: S.optionalKey(S.NullOr(S.String)),
    stream_name: S.optionalKey(S.NullOr(S.String)),
    stream_type: S.optionalKey(S.NullOr(S.String)),
  }),
});
type LiveNode = typeof LiveNode.Type;
const LivePipeline = S.Struct({
  pipeline_id: S.String,
  name: S.String,
  version: S.Int,
  enabled: S.Boolean,
  nodes: S.Array(LiveNode),
  edges: S.Array(S.Struct({ source: S.String, target: S.String })),
});
type LivePipeline = typeof LivePipeline.Type;

export type IngestClient = ReturnType<typeof ingestClient>;

// OpenObserve's open-source build has the one organization.
const organization = "default";
const functionsPath = `/api/${organization}/functions`;
const pipelinesPath = `/api/${organization}/pipelines`;

const Functions = S.Struct({ list: S.Array(S.Struct({ name: S.String, function: S.String })) });
const Pipelines = S.Struct({ list: S.Array(LivePipeline) });
const Created = S.Struct({ id: S.String });

/** The function and pipeline API of one OpenObserve server, as one service account. */
export const ingestClient = (http: HttpClient.HttpClient, server: OpenObserveServer) => {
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
  const list = <A, I>(schema: S.Codec<A, I>, operation: string, path: string) =>
    execute(operation, path, HttpClientRequest.get(path)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.mapError(failure(operation, path)),
    );
  /** Delete one object; one already gone counts as deleted. */
  const remove = (operation: string, path: string, target: string) =>
    execute(operation, target, HttpClientRequest.delete(path)).pipe(
      Effect.flatMap((response) =>
        response.status === 404 ? Effect.void : ok(operation, target)(response),
      ),
    );

  return {
    functions: list(Functions, "list functions", functionsPath).pipe(
      Effect.map((body) => body.list),
    ),
    pipelines: list(Pipelines, "list pipelines", pipelinesPath).pipe(
      Effect.map((body) => body.list),
    ),
    /** Functions are keyed by name: PUT answers 404 for one not yet created. */
    saveFunction: (fn: IngestFunction) => {
      const body = { name: fn.name, function: fn.vrl, params: "row", transType: 0 };
      return execute(
        "save function",
        fn.name,
        HttpClientRequest.bodyJsonUnsafe(
          HttpClientRequest.put(`${functionsPath}/${fn.name}`),
          body,
        ),
      ).pipe(
        Effect.flatMap((response) =>
          response.status === 404
            ? execute(
                "save function",
                fn.name,
                HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(functionsPath), body),
              ).pipe(Effect.flatMap(ok("save function", fn.name)))
            : ok("save function", fn.name)(response),
        ),
      );
    },
    removeFunction: (name: string) => remove("delete function", `${functionsPath}/${name}`, name),
    createPipeline: (body: ReturnType<typeof pipelineBody>) =>
      execute(
        "create pipeline",
        body.name,
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(pipelinesPath), body),
      ).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Created)),
        Effect.map((created) => created.id),
        Effect.mapError(failure("create pipeline", body.name)),
      ),
    /** Replace the pipeline `live`; OpenObserve raises its version itself. */
    updatePipeline: (live: LivePipeline, body: ReturnType<typeof pipelineBody>) =>
      execute(
        "update pipeline",
        body.name,
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.put(pipelinesPath), {
          ...body,
          pipeline_id: live.pipeline_id,
          version: live.version,
        }),
      ).pipe(Effect.flatMap(ok("update pipeline", body.name))),
    removePipeline: (pipelineId: string) =>
      remove("delete pipeline", `${pipelinesPath}/${pipelineId}`, pipelineId),
  };
};
