# OpenObserve search

Status: accepted. The search is a direct operation on the control host's front end. It answers at once and stores nothing.

`ops observe search` runs one read-only SQL query over an OpenObserve log or trace stream. The front end holds the platform's observability account, so the workstation never receives that credential.

## Why a direct operation

A job's result goes through its journal, and a journal line cannot carry a large JSON document intact. Search results are large by design, so the search is a direct operation: the front end runs the query inside the RPC call and returns the whole document as one string. No job row is written, and no journal transport is involved.

The front end holds the runner token that `ops login` mints (`LoginToken`). It reads that token only to start OpenBao for this one call. The token is given to OpenBao alone, and it is never placed in a request, a reply or an error.

## The request

The caller chooses:

- the stream type, `logs` or `traces`;
- an SQL query of at most 64 KiB, counted in UTF-8 bytes and never empty;
- a window with an explicit zone. A date alone, or a time without an offset, is refused;
- a hit limit from 1 to 1000.

The window must start before it ends. The workstation checks these rules before it sends the call, and the front end checks them again on receipt through the same schema, so the two sides cannot disagree.

## The fixed server request

The module sends one request and nothing else can be set:

- `POST /api/default/_search?type=<stream type>`;
- the body `query: { sql, start_time, end_time, from: 0, size }`, with times in epoch microseconds.

The caller controls no method, endpoint, organization, header, credential or option. Redirects are refused, so the credential is never sent to another host. The request has a 30 second limit and the response body an 8 MiB ceiling.

The request omits `track_total_hits`. In OpenObserve v1.1.2, enabling that flag replaces the requested rows with a count-only result, including for grouped SQL. Without it, the server returns the selected columns and aggregates.

## What bounds the response

- The status must be 200. Any other status fails with the status only, and the body is not read.
- The body is counted as its bytes arrive, because the fetch client does not apply a size limit by itself.
- The request runs inside `HttpClient.withScope` within `Effect.scoped`. When the search fails or ends, the connection is aborted and an unread body is dropped. This covers rejected, partial, oversize and redirected answers.
- The request does not inject its own abort signal, because the fetch client sets one. The scope is the only abort path.

## The answer

The answer must be a JSON object with `took`, `total`, `hits` and `is_partial`, and it may carry `function_error`. The response schema checks each field:

- `took` is a finite number, zero or more;
- `total` is an integer, zero or more;
- each hit is a JSON object, whose columns this module does not know.

`function_error` is an array of strings, optional, and absent on success. The OpenAPI document of v1.1.2 declares it that way, and the pinned-image probe agreed. The search fails when the array is not empty.

The search also fails when the answer is partial, the body is not JSON, a field is missing or has the wrong type, the body is over 8 MiB, the status is not 200, or the search does not answer within 30 seconds.

The hit limit can cut the answer. `total` is the server-reported count for the returned page, and does not prove that all matching rows were returned. Use an explicit SQL aggregate such as `COUNT(*)` when a full match count is needed.

## The output

On success the operation returns one JSON document: `took`, `total`, and `hits`, with each hit restored to its JSON object. The CLI prints that string and nothing else. A failed search prints nothing, so an incomplete answer cannot look complete.

## Errors

Errors are fixed text or a status. They never carry an HTTP cause, a request, a header or a response body. A rejected query reports `HTTP 400` only, because the server's reason can name a column or a value, and this boundary cannot prove that a reason is free of the credential. Passing the reason through is a later change that needs its own proof.

If the platform account cannot be read or the server cannot be located, the error says the account is unavailable, without the layer's own message. If the front end has no runner token, the error is `run ops login`.

## Authority boundary

The operation keeps the automation credential off the workstation and out of its reply, and the Unix file protection of the runner token and fleet token is unchanged. It does not limit what the operator's own OpenBao authority can do. The operator's OpenBao policy can read the platform's data paths, so an operator with that authority can read the automation credential outside this command. Revoking or narrowing that authority is a separate change, and it is not part of this operation.

## Read-only

The operation exposes only the search route. It has no SQL keyword check: the search API is read-only on the server, and a keyword list would reject valid queries while proving nothing. The server's refusal of writes and multiple statements is the guarantee.

## Usage

```
ops observe search --type logs --since 2026-01-01T09:00:00Z --file query.sql
ops observe search --type traces --since 2026-01-01T09:00:00+02:00 \
  --until 2026-01-01T10:00:00+02:00 --file traces.sql --limit 20
```

`--until` defaults to the time the workstation sends the call. Both timestamps need a zone.

## Where the code is

- `src/OpenObserveSearch.ts`: the request schema, the result schema, the `Search` service, and the direct operation.
- `src/Remote.ts`: `observeSearch`, which calls the operation over the front end's socket.
- `src/Jobs.ts`: the `observe search` command.
- `src/Cartridge.ts`: `observabilityAccess`, the only source of the account.
