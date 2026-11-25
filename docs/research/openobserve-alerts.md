# OpenObserve alerts as Alchemy resources

Read on 2026-11-25. Scope: OpenObserve v1.1.2, which `tools/alchemy/platform/observability/cartridge.json:7` pins.

## How to read the citations

- `O2 path:line` means the OpenObserve source at tag v1.1.2, commit `d16d693ba99bc20621a58b948ecbcad7ec7fa882`. Permalink form: `https://github.com/openobserve/openobserve/blob/d16d693ba99bc20621a58b948ecbcad7ec7fa882/<path>#L<line>`. I read a shallow clone of that tag.
- `repo path:line` means a file in `~/build/roamancer`. `tavern path:line` means a file in `~/build/tavern`.
- Web pages are not version-pinned. Where a page and the source disagree, the source wins.
- "Unverified" means no primary source I read supports the fact. I ran no live query and made no request to any host. Stream and label names below come from the repo's own dashboards, which is indirect evidence only.

## Summary (BLUF)

1. **API.** Use the v2 alerts API (`/api/{org}/v2/alerts`, folder `default`), plus the unversioned destination and template APIs. There is no v1 alerts route in v1.1.2. Alerts are **not** idempotent by name: the name unique index was dropped, so a second POST makes a second alert. Alchemy must store the alert `id` (KSUID, a time-sortable 27-character id) that create returns, as the dashboard resource stores `dashboardId`. Destinations and templates are keyed by name: POST fails if the name exists, PUT fails if it does not.
2. **Webhook.** A destination can carry any headers, so `Authorization: Bearer <token>` works. A custom-kind template body goes out exactly as written. It can emit `{"message":{"body":"..."}}`. Values in `{rows}` and in row columns are JSON-escaped, but with gaps. Values in `{alert_name}`, `{alert_description}`, `{stream_name}` and similar are not escaped at all.
3. **Blocking risk.** OpenObserve refuses a destination URL whose host resolves to a private address (10/8, 172.16/12, 192.168/16, 100.64/10 which is Tailscale's range, loopback, link-local). The `openobserve` service needs `ZO_SSRF_ALLOWED_HOSTS` (or `_CIDRS`) if Tavern is reached on one of those. That is a cartridge change. Where Tavern runs in production is unverified: nothing in the repo deploys it.
4. **Signals.** a (restart loop) and b (failed allocation) have Nomad counters and gauges. c (ERROR spike) works only for apps that export OTLP logs; no collector receiver reads container or journal logs. d (slow p95) has **no Traefik signal**: Traefik is not configured for metrics and the collector has no Traefik scrape job. App server spans give a usable p95 per service if the app exports traces.
5. **Secret header.** OpenObserve stores header values as plain JSON in its metadata database and `GET` returns them in clear text. Alchemy must hold only an OpenBao reference and read the token when it reconciles.

## What the dashboard code does today

- Sign-in: HTTP Basic auth with the service account's email as user name and its OpenBao token as password, on every request (`repo tools/alchemy/src/OpenObserve.ts:63-68`). The account is `automation.default@sa.internal`; the token is at `platform/data/stages/platform-observability/openobserve`, key `automation_token` (`repo tools/alchemy/platform/observability/cartridge.json:95-101`).
- Server address: found from Nomad's service list, then `http://<address>:<port>` (`repo tools/alchemy/src/OpenObserve.ts:40-61`).
- Organization `default`, folder `default`, base path `/api/default/dashboards` (`repo tools/alchemy/src/OpenObserveDashboard.ts:130-132`).
- Drift check: the dashboard hash. A plan compares the live hash with the stored one (`repo tools/alchemy/src/OpenObserveDashboard.ts:48-52`). Alerts have no hash (see question 1).
- Whether `automation.default@sa.internal` may create alerts, destinations and templates is unverified. The role it holds is not in the repo files I read.

## Tavern side (verified)

- Route: `POST /api/v1/channels/:channel_id/messages` in the `:bot_api` scope (`tavern lib/tavern_web/router.ex:138-142`).
- Auth: header `Authorization: Bearer <token>`. Any other form gets 401 (`tavern lib/tavern_web/plugs/require_bot_auth.ex:10-14`).
- Body: the controller needs a top-level `"message"` map; the map is passed on with `channel_id` added (`tavern lib/tavern_web/controllers/api/message_controller.ex:27-31`, the `create` clause). `send_message` needs the key `"body"` inside it (`tavern lib/tavern/bots/commands.ex:28`). So `{"message":{"body":"..."}}` is right. `{"body":"..."}` alone gets `invalid_body`.
- Limits: body length 1 to 4000 (`tavern lib/tavern/chat/message.ex:82-83`). The controller can also answer 403 (bot not allowed in the channel), 404, slowmode and rate-limit errors (`message_controller.ex:33-62`). OpenObserve does not retry on any of these, so a refused post is lost (see "Failure handling").

## 1. The alert API at v1.1.2

### Routes

| Object | Method and path | Source |
|---|---|---|
| Alert list, create | `GET`, `POST /api/v2/{org}/alerts` | O2 `src/api/http/src/handler/http/router/mod.rs:1137` |
| Alert get, update, delete | `GET`, `PUT`, `DELETE /api/v2/{org}/alerts/{alert_id}` | same file `:1141` |
| Destination list, create | `GET`, `POST /api/{org}/alerts/destinations` | same file `:1187` |
| Destination get, update, delete | `GET`, `PUT`, `DELETE /api/{org}/alerts/destinations/{name}` | same file `:1189` |
| Template list, create | `GET`, `POST /api/{org}/alerts/templates` | same file `:1180` |
| Template get, update, delete | `GET`, `PUT`, `DELETE /api/{org}/alerts/templates/{name}` | same file `:1183` |
| Template preview | `POST /api/{org}/alerts/templates/preview` | same file `:1182` (use unverified) |
| Folder | `/api/v2/{org}/folders/{folder_type}` | same file, "Folders (v2)" block |

There is no `/api/{org}/{stream}/alerts` (v1) route in the router file at this tag. A search for `alerts` in the router shows only the v2 and incident, template and destination routes.

### Folders

- Create takes `?folder=<id>`; if absent it is `default` (`O2 src/common/src/utils/http.rs:125-130`). If the body also carries `folder_id` and it differs, create returns 400 (`O2 src/api/management/src/request/alerts/mod.rs:231-237`).
- The `default` alerts folder is created on first use (`O2 src/core/src/alerts/alert.rs:1134-1140`). Any other folder must exist or create fails.
- A folder id is the folder's id, not its name. Use `default` and avoid managing folders.

### Alert create body (`CreateAlertRequestBody`)

Source: `O2 src/api/management/src/models/alerts/mod.rs:54-` (struct `Alert`, flattened into the create body: `.../requests.rs:54-`). Keys that matter:

```json
{
  "name": "restart_loop",
  "stream_type": "metrics",
  "stream_name": "nomad_client_allocs_restart",
  "is_real_time": false,
  "enabled": true,
  "query_condition": { "type": "promql", "promql": "...", "promql_condition": { "column": "value", "operator": ">=", "value": 2 } },
  "trigger_condition": { "period": 5, "operator": ">=", "threshold": 1, "frequency": 1, "frequency_type": "minutes", "silence": 30 },
  "destinations": ["tavern"],
  "template": "tavern_alert",
  "row_template": "{service_name}: {errors} errors",
  "description": "",
  "tz_offset": 0
}
```

- `enabled` defaults to `false` (`#[serde(default)]`). A create without `"enabled": true` makes a paused alert.
- `destinations` must be non-empty and every name must exist, or create returns an error (`O2 src/core/src/alerts/alert.rs:731-755`, error `AlertDestinationMissing` declared at `:129`).
- `template` (optional) names a template; it must exist (`:715-722`). The alert-level template wins over the destination's (`O2 src/core/src/alerts/alert.rs:2383-2392`).
- `stream_name` must not be empty for a non-SLO alert (`:686-689`), even for PromQL. Use the metric's stream name.
- Name rules: the name must not contain `/`, and must not contain any of `: # ? % &`, whitespace, `'` or `"` (`O2 src/config/src/utils/str.rs:45-46`, check at `O2 src/core/src/alerts/alert.rs:630`). Use `[a-z0-9_]`.
- `trigger_condition.period`, `.frequency` and `.silence` are all **minutes** on the HTTP side. The HTTP model renames them and converts `frequency` to seconds with `* 60` (`O2 src/api/management/src/models/alerts/mod.rs:863-866`). The stored model's `frequency` is seconds. Frequency must be between 1 second and 1 year (`O2 src/core/src/alerts/alert.rs:1076`); the server default tick is `ZO_ALERT_SCHEDULE_INTERVAL`, 10 seconds (`O2 src/config/src/config.rs:2666`).
- `query_condition.type` is `custom`, `sql` or `promql` (`.../models/alerts/mod.rs`, enum `QueryType`; the core also has an `slo` type).
- `stream_type` values: `logs`, `metrics`, `traces`, and others (`O2 src/config/src/meta/stream.rs:124-132`).

### Idempotency

- **Create returns the id.** Response: `{"code":200,"message":"Alert saved","id":"<ksuid>","name":"<name>", ...}` (`O2 src/api/management/src/request/alerts/mod.rs:261-269`; shape `O2 src/common/src/meta/http.rs:38-48`).
- **Name is not unique.** Migration `m20250320_000001_remove_alert_name_unique_constraint` drops the index on org, stream type, stream name and name (`O2 src/infra/src/table/migration/m20250320_000001_remove_alert_name_unique_constraint.rs:28-45`). I found no later migration that adds it back, by searching the migration directory for the index constant. Create inserts a new row with a fresh KSUID each time (`O2 src/infra/src/table/alerts/mod.rs:347-394`). The only duplicate guard compares ids and applies only when the body carries an `id`: `CreateAlreadyExists` unless `?overwrite=true` (`O2 src/core/src/alerts/alert.rs:644-650`). Even with `overwrite` it inserts a new row (comment at `:7413-7416`).
- **Consequence.** Alchemy keeps the id in resource output. On a lost id (state loss), adopt by `GET /api/v2/default/alerts?folder=default&alert_name_substring=<name>` (`ListAlertsQuery`, `O2 .../models/alerts/requests.rs:453-491`; response `{"list":[{"alert_id":...,"name":...}]}`, `.../responses.rs:32-50`) and match the exact name; delete extra copies. This is the same repair the dashboard resource does with its stored id.
- **Update** is `PUT /api/v2/{org}/alerts/{id}` with the full body (`O2 src/api/management/src/request/alerts/mod.rs:1970-2015`). An invalid id returns 404.
- **Delete** is `DELETE /api/v2/{org}/alerts/{id}`. A missing alert returns 404 (`:2166-2187`, and the not-found tail of that function). Treat 404 as deleted, as `OpenObserveDashboard.remove` does.
- **Drift.** The dashboard hash has no alert equivalent. `GET` returns `updated_at` in seconds (`O2 .../models/alerts/mod.rs:155,627`). I did not verify that every write, including UI edits, bumps it. Compare the fields Alchemy manages instead.

### Destination (HTTP) body

Source: `O2 src/api/management/src/models/destinations.rs`, struct `Destination`.

```json
{
  "name": "tavern",
  "type": "http",
  "url": "https://<tavern host>/api/v1/channels/<channel_id>/messages",
  "method": "post",
  "headers": { "Authorization": "Bearer <token>", "Content-Type": "application/json" },
  "template": "tavern_alert",
  "skip_tls_verify": false
}
```

- Leave `destination_type_name` and `output_format` out. `destination_type_name` selects a vendor renderer or a vendor key stamp (`O2 src/core/src/alerts/alert.rs:3047-3062`).
- `template` on a destination is optional at this version (`O2 .../models/destinations.rs`, `into`). Name it on the alert instead, or on both.
- Create: `POST`. A name that exists returns 400 `AlreadyExists` (`O2 src/core/src/alerts/destinations.rs:206`). Update: `PUT /…/{name}`; a missing name returns 404 (`:211`, error map at `O2 src/core/src/http.rs:146-153`). So Alchemy must read first, or try PUT and fall back to POST.
- Delete: 409 if any alert (or pipeline) uses it (`O2 src/core/src/alerts/destinations.rs:370-380`). Delete alerts first. A missing name returns 404.
- Names may not contain `/` or the OFGA-unsupported characters (`:199-201`).
- **SSRF check on save and on every send** (`O2 src/core/src/alerts/destinations.rs:162-168` and `O2 src/core/src/alerts/alert.rs:3238-3246`; policy at `O2 src/config/src/utils/ssrf_guard.rs:72-150`, private ranges at `:261-280`). Rules that apply to Tavern:
  - A literal IP in a private range is refused. A hostname is refused if it is `localhost`, or ends in `.internal`, `.local`, `.localdomain` or `.lan`.
  - The async check also resolves the name and tests each address (`:215-255`). A `*.ts.net` name resolves to 100.64.0.0/10, which is refused (`:273`).
  - The exception: `ZO_SSRF_ALLOWED_HOSTS` (comma-separated host names) or `ZO_SSRF_ALLOWED_CIDRS`, which only send-only destinations honour (`O2 src/config/src/config.rs:1942-1946`). Link-local and cloud metadata addresses stay blocked even for allowed hosts (comment at `:168`).
  - Both variables need a restart (doc comments at `config.rs:1941-1945`). The cartridge's `openobserve` service has no such variable today (`repo tools/alchemy/platform/observability/cartridge.json:15-27`). Adding one is a cartridge change, which `AGENTS.md` says must wait on a branch until the switch.

### Template body

`POST /api/{org}/alerts/templates` with `{"name":"tavern_alert","type":"http","body":"...","kind":"custom"}`. `kind` is `custom` (default) or `content` (`O2 .../request/alerts/templates.rs:65-90`). Create returns an error if the name exists (`O2 src/core/src/alerts/templates.rs:93-94`); `PUT` fails if it does not (`:100-105`). Names starting with `prebuilt_` or equal to `o2_default_content` are reserved (`:78-89`). Delete returns 409 while a destination uses it (`O2 src/core/src/http.rs:161-163`). The body must be non-empty (`:63-65`).

## 2. Webhook destinations

### Headers

- `headers` is a string-to-string map (`O2 src/config/src/meta/destinations.rs:117`). On each send, every non-empty key and value is added to the request (`O2 src/core/src/alerts/alert.rs:3262-3272`). An empty value is skipped, so an empty token silently sends no `Authorization` header.
- If no `Content-Type` header is set, it sends `Content-type: application/json` (`:3274-3276`). Tavern's `:accepts ["json"]` is satisfied either way.
- Method comes from `method`: `post`, `put` or `get` (`O2 src/config/src/meta/destinations.rs:134-141`).

### Template path

- Alert-level template, else destination template, else the org default, else a compiled-in default (`O2 src/core/src/alerts/alert.rs:2383-2392`, `:2967-2973`; `O2 src/core/src/alerts/notifications/org_default.rs:138`).
- A **custom** template goes through `apply_custom_template` and the resulting string is sent as the request body unchanged (`O2 src/core/src/alerts/alert.rs:3093-3104`, then `send_http_notification` at `:3238`). Nothing parses it as JSON. If the result is invalid JSON, Tavern answers 400.
- A **content** template gives a fixed vendor or webhook envelope (`O2 src/core/src/alerts/alert.rs:3115-3135`; webhook envelope `O2 src/core/src/alerts/notifications/render/webhook.rs`, described in `render/mod.rs:59` as "a versioned machine contract"). It cannot make Tavern's body. Use `kind: custom`.

### Variables

All come from `apply_custom_template` (`O2 src/core/src/alerts/notifications/custom.rs:36-80`): `{org_name}`, `{stream_type}`, `{stream_name}`, `{alert_name}`, `{alert_type}`, `{alert_period}`, `{alert_operator}`, `{alert_threshold}`, `{alert_count}` (rows returned), `{alert_agg_value}`, `{alert_level}`, `{alert_status}` (`firing` or `resolved`), `{alert_description}`, `{alert_url}`, `{alert_start_time}`, `{alert_end_time}`, `{alert_trigger_time}` (microseconds), `{alert_trigger_time_millis}`, `{alert_trigger_time_seconds}`, `{alert_trigger_time_str}`, `{alert_priority}`, `{alert_tags}`, `{rows}`. Also `{alert_promql_operator}` and `{alert_promql_value}` for PromQL alerts (`:82-87`). Any selected column of the query result is a variable too: `{service_name}` gives the distinct values of that column, joined with `, ` (`custom.rs:188-195`). `{var:N}` truncates to N characters. The docs page lists the same set (https://openobserve.ai/docs/user-guide/alerts/templates/, read 2026-11-25, not version-pinned).

### Can a template emit `{"message":{"body":"..."}}` safely? Yes, under four rules

Template body (custom kind):

```json
{"message":{"body":"[{alert_status}] {alert_name}\n{rows}\nPeriod {alert_period} min, started {alert_start_time}. {alert_url}"}}
```

with alert `row_template` = `{service_name}: {errors} errors` (row template: `O2 src/core/src/alerts/alert.rs:2848-2860`, `3537-3595`).

How each value is escaped:

- `{rows}`, row columns, `context_attributes` and endpoint metadata variables pass through `format_variable_value` for non-email destinations (`O2 .../custom.rs:384-403`, `:416-449`). It escapes `"`, `\`, `\n`, `\r`, `\t`.
- Rows are joined with a literal `\n` (backslash and n), which is valid inside a JSON string (`custom.rs:451`).
- The first block (`{alert_name}`, `{alert_description}`, `{stream_name}`, `{alert_url}`, `{org_name}`...) uses a plain `.replace` with **no escaping** (`custom.rs:36-80`).

Failure cases, stated exactly:

1. **Unescaped fixed fields.** A quote or backslash in `{alert_name}` or `{alert_description}` breaks the JSON. Names cannot contain `"` or `'` (name rule above), but `\` is allowed. Keep names and descriptions to `[a-z0-9_ .-]` or leave `{alert_description}` out. `{stream_name}` is a stream name Alchemy controls.
2. **Rare control characters.** `format_variable_value` writes NUL and ESC as `\u{0}` and `\u{1b}` (`custom.rs:384-403`). These are not valid JSON escapes. Other control characters below 0x20, such as `\x03`, pass through raw and are also invalid in a JSON string. A log line with ANSI colour codes would break the request. The queries below return service names and counts only, never message text.
3. **Apostrophe.** `'` becomes `\\'` (backslash, backslash, quote). The JSON stays valid, but Tavern shows `\'`. Cosmetic.
4. **Double escaping in rows.** Each row is escaped once when the row template renders (`alert.rs:3567`) and again when `{rows}` joins them (`custom.rs:434-449`). A value with `"` or `\` would show extra backslashes. Plain service names and numbers are not affected.
5. **`"{rows}"` as a whole value changes meaning.** If the template has `"{rows}"` right after a `:` (a JSON value position) the engine inserts a JSON array, not a string (`custom.rs:93-130` and `:281-293`, `is_json_value_position`). Write `{rows}` inside a longer string, as in the example, and it stays a string. Do not write `"body":"{rows}"`.
6. If `row_template` is empty, `{rows}` renders as an empty string (`alert.rs:2848-2850`).
7. **Length.** Tavern refuses bodies over 4000 characters (above). Rows are not capped by default. Use `{rows:N}` to cap the count in the JSON-value form (`custom.rs:93-130`); in the string form, bound the rows in SQL with `LIMIT 20`. The `{var:N}` form truncates a column's text.

I did not run `apply_custom_template`. The golden tests in `custom.rs` (module `golden`, from `custom.rs:458`) pin its current output byte for byte; I did not read them line by line. A live check should use the preview endpoint (`POST /api/default/alerts/templates/preview`, use unverified) before the first real send.

## 3. Scheduled alert types

Source for all of this: `O2 src/core/src/alerts/mod.rs` (`evaluate_scheduled`).

### SQL alerts (`query_condition.type: "sql"`)

- The SQL runs over the last `period` minutes. The scheduler adds the time range (`mod.rs:366-376`); do not put a time filter in the SQL.
- With no `aggregation` block, the **number of rows returned** is compared with `trigger_condition.operator` and `.threshold` (comment on `count_query_sql`: "Alert if No. of events means ROWS RETURNED (i.e. the number of groups)", `O2 src/config/src/meta/alerts/level.rs:457-468`). So write the condition into the SQL (`GROUP BY ... HAVING ...`) and set `operator: ">="`, `threshold: 1`. Then `{alert_count}` is the number of offending groups.
- Rows are fetched up to a size floor of 100 (`level.rs:547-554`); a threshold of 1 never needs the count-plus-sample path (`level.rs:446-455`). `GROUP BY` is valid on that path anyway because it wraps the query as a subquery (`level.rs:469-475`).
- The SQL must name streams that exist, or the evaluation errors and skips (`mod.rs:344-352`).
- The `aggregation` block is the alternative: a function, `group_by` and a `having` condition; with `multi_alert` one notification per group (`O2 src/config/src/meta/alerts/mod.rs:740-773`). Plain SQL is simpler for these rules.

### PromQL alerts (`query_condition.type: "promql"`)

- Needs `promql` and a **mandatory** `promql_condition` (`{column, operator, value}`); the code unwraps it (`mod.rs:183`). If it is absent the evaluation panics or fails; always send it.
- The engine runs `(<promql>) <operator> <value>` as a range query over the last `period` minutes (`mod.rs:200-208`). A series appears in the result if the condition held at **any step** in the window. The recorded value is the last sample of that series (`mod.rs:268-270`).
- The number of such series is then compared with `trigger_condition.operator` and `.threshold`. With `>=` and `1`, any matching series fires (`mod.rs:283`, `evaluate_level_over_items`).
- `promql_multi_alert: true` runs the raw expression and classifies each series in code, for one notification per series. It cannot combine with recovery notices or notification grouping (`O2 src/core/src/alerts/alert.rs:484-490`).
- `increase()` and `rate()` need at least two samples in the range, otherwise no value (`O2 src/promql/src/functions/extrapolated.rs:59` test `test_rate_single_sample`, calling `extrapolated_rate` in `O2 src/config/src/meta/promql/value.rs`, which I did not read).

### Thresholds, period, frequency, silence

| Field | Unit on HTTP | Meaning |
|---|---|---|
| `period` | minutes | Length of the evaluated window |
| `frequency` (with `frequency_type: "minutes"`) | minutes | How often the alert runs. `cron` is the alternative |
| `operator`, `threshold` | row count or series count | Fires when the count meets it. `warning_threshold` adds a second level (`O2 src/config/src/meta/alerts/mod.rs:55-91`) |
| `silence` | minutes | After a delivered notification, no further delivery for this long (`O2 src/core/src/alerts/scheduler/handlers.rs:513-521`; range check `alert.rs:1080`) |
| `pending_period_sec` | seconds | The condition must hold across evaluations for this long before it fires. Allowed on scheduled alerts only; refused on real-time (`alert.rs:830-836`). Logic at `handlers.rs:915-940`. I found no `enterprise` gate on this path in `handlers.rs`; the feature gates there are on other items |
| `keep_firing_for` | seconds | Condition must stay clear this long before recovery (`alert.rs:841`) |
| `notify_on_recovery` | bool | One message when the alert stops firing. `{alert_status}` is `resolved` in it (`custom.rs:55`). Off by default |

### Silence and deduplication

- **Silence** is per alert and is the practical duplicate guard. Set it to at least the frequency; 30 minutes suits these rules.
- The `deduplication` block (fingerprints, `time_window_minutes`, grouping) is in `config/src/meta/alerts/deduplication.rs`. The delegating module says it "is only compiled when the enterprise feature is enabled" (`O2 src/core/src/alerts/deduplication.rs:18-19`). The image is `openobserve/openobserve:v1.1.2`, the open-source build as far as the repo shows (the dashboard code says "open-source build has the one organization", `repo tools/alchemy/src/OpenObserveDashboard.ts:129`). So deduplication and on-call routing are unavailable and unverified. Do not rely on them.
- I did not check what an alert update does to a running silence window.

## 4. The signals

### What the collector ingests

From `repo tools/alchemy/platform/observability/cartridge.json:65-66` (the `OTEL_CONFIG` text):

- Receiver `otlp` (HTTP, on the node's service address, port 4318) feeds traces, logs and metrics.
- Receiver `prometheus` scrapes job `nomad` every 15 s at `NOMAD_TARGET` = `127.0.0.1:4646`, path `/v1/metrics?format=prometheus`. The collector runs on every node (`placement: EveryNode`, `:61-63`), so each node scrapes its own Nomad agent.
- Exporter `otlp_http/openobserve` posts to `/api/default` with Basic auth. With no stream-name header, OpenObserve writes to the stream called `default` (`O2 src/core/src/logs/otlp.rs:151-153`; the traces path is the same stream name by the dashboards' `FROM "default"`).
- There is **no** `filelog`, `journald` or `docker_stats` receiver, and no Traefik scrape job.
- Nomad exposes Prometheus metrics, allocation metrics and node metrics because `nomad-node.nix` sets `prometheus_metrics`, `publish_allocation_metrics` and `publish_node_metrics` (`repo nixos/modules/nomad-node.nix:224-228`).
- The platform gives each app `OTEL_EXPORTER_OTLP_ENDPOINT` (`repo tools/alchemy/src/Job.ts:696-722`). "An app exports only the signals its own `OTEL_<SIGNAL>_EXPORTER` variables turn on" (`Job.ts:697-698`). The platform does not set `OTEL_SERVICE_NAME` (a search of `tools/alchemy/src` found none), so each app's `service_name` is whatever the app picks. Its match to the Nomad job name is by convention only, unverified.

Metric stream names and the label `exported_job` come from the repo's own dashboard (`repo tools/alchemy/platform/observability/dashboards/nomad.json:371,495,...`). The label is `exported_job`, not `job`, because the scrape job is named `nomad` (Prometheus renames a clashing label to `exported_<name>`; this is general Prometheus behaviour, which I did not check in the receiver source). No live data was read; mark all names below as "from the dashboard, unverified live".

Nomad metric definitions, read through a page summarizer on 2026-11-25 (https://developer.hashicorp.com/nomad/docs/reference/metrics, not version-pinned; check the exact rows before relying on them):

- `nomad.client.allocs.restart`: counter, "Number of task restarts", labels `alloc_id, host, job, namespace, task, task_group`.
- `nomad.nomad.job_summary.failed`: gauge, "Number of failed allocations for a job", labels `host, job, namespace, task_group`.
- `nomad.client.allocs.failed`: counter, "Number of failed allocations", same labels as restart. The dashboard does not use it, and I cannot say it is emitted. Unverified.

### a. Restart loop (>= 3 restarts of a job's task in 15 minutes)

Signal exists: `nomad_client_allocs_restart` (stream type `metrics`). One series per allocation and task, a cumulative count. The dashboard note says Nomad keeps the count for 24 hours after a restart (`nomad.json:475`).

Two traps:

- A series is born at its first restart, at value 1. `increase()` treats a series' first sample as its baseline, so three restarts of one fresh allocation show an increase of about 2 (the engine also extrapolates; exact result unverified). Use a threshold of 2 on `increase`, or accept a miss on the first restart.
- A task that exhausts its restart attempts fails the allocation; Nomad then reschedules it as a new allocation with a new `alloc_id` and a fresh series. The restart count does not carry over. That case is rule b.

Query (PromQL, `stream_type: metrics`, `stream_name: nomad_client_allocs_restart`):

```
sum by (exported_job) (increase(nomad_client_allocs_restart[15m]))
```

Condition `promql_condition: {column:"value", operator:">=", value: 2}`, `promql_multi_alert: true` (one notice per job; row labels carry `exported_job`), `trigger_condition: {period: 5, operator: ">=", threshold: 1, frequency: 1, silence: 30}`. A short `period` is right because the query already looks back 15 minutes at each step; a longer `period` would reach back further than 15 minutes. With `multi_alert` the template's `{exported_job}` is available as a group variable named `group.exported_job` (`custom.rs:205-226`, the `group.` prefix); I did not verify the variable name end to end.

Fallback if `increase` misbehaves on young series: `count by (exported_job) (changes(nomad_client_allocs_restart[15m]) > 0)`, which counts allocations with any change. `changes` exists in the engine (`O2 src/promql/src/functions/changes.rs`, name only; behaviour unverified). It does not count to three.

### b. Failed allocation

Signal exists: `nomad_nomad_job_summary_failed` (gauge, per job and task group). It is cumulative for the job summary, so alert on growth. The dashboard already uses it that way (`nomad.json`, query `sum by (exported_job) (increase(nomad_nomad_job_summary_failed{...}[1h])) > 0`).

```
sum by (exported_job) (increase(nomad_nomad_job_summary_failed[10m]))
```

`promql_condition: {column:"value", operator:">", value: 0}`, `promql_multi_alert: true`, `period: 5`, `frequency: 1`, `silence: 60`.

Open points (all unverified): job summary metrics are emitted by Nomad servers; I did not check which nodes are servers, so a scrape of a client-only node may show none, and servers could duplicate the series (use `max by (exported_job, task_group)` if so). A purged job resets its summary. The summary does not count a stopped or completed allocation as failed.

### c. ERROR spike (>= 20 ERROR lines in 5 minutes per service)

Signal exists only for apps that export OTLP logs. Nothing reads container stdout or the journal (see above).

- Stream: type `logs`, name `default`. The service-name column is `service_name`. The severity columns are `severity` (text) and `severity_number` (integer). All three names come from the repo's dashboards (`repo tools/alchemy/platform/observability/dashboards/services.json`, log queries use `service_name`, `severity`, `severity_number >= 13`), plus the source: `severity` is the record's `severity_text` if present, else the OTel short name from the number; `severity_number` is stored when non-zero (`O2 src/core/src/logs/otlp.rs:108-118`).
- Match on `severity_number`, not text. The text keeps the app's own spelling (`ERROR`, `error`, `Error`). OTel numbers 17 to 20 are ERROR variants (`ERROR`, `ERROR2` ...) and 21 to 24 are FATAL (`O2 src/core/src/ingestion/grpc.rs:58-65,273-285`).

```sql
SELECT service_name, count(*) AS errors
FROM "default"
WHERE severity_number >= 17
GROUP BY service_name
HAVING count(*) >= 20
```

`query_condition.type: "sql"`, `stream_type: "logs"`, `stream_name: "default"`; `trigger_condition: {period: 5, operator: ">=", threshold: 1, frequency: 1, silence: 30}`; `row_template: "{service_name}: {errors} errors"`. To count only exact ERROR and not FATAL, use `severity_number BETWEEN 17 AND 20`. Exclude noise rows with a `NOT IN` on `http_url` as the dashboard does if health checks log at error level.

Not run against live data. `HAVING count(*)` is standard SQL on the engine's DataFusion base; I did not execute it. If it fails, wrap it: `SELECT * FROM (SELECT service_name, count(*) AS errors FROM "default" WHERE ... GROUP BY service_name) WHERE errors >= 20`.

To cover apps that only write to stdout, the collector needs a `filelog` receiver on Podman's log files, or the apps need an OTLP log exporter. That is a cartridge change.

### d. Slow p95 (routed app, p95 > 2 s for 10 minutes)

**The Traefik signal is missing.**

- The Traefik job passes no `--metrics.*` flag (`repo tools/alchemy/platform/ingress/cartridge.json:25-45`; Traefik v3.7.18 at `:7`). Traefik sends no metrics by default.
- The collector has no Traefik scrape job.
- To add it: start Traefik with `--metrics.otlp=true` and an HTTP endpoint pointing at the collector's OTLP/HTTP receiver. Traefik's OTLP options are `metrics.otlp.http.endpoint` (default `https://localhost:4318`), `pushInterval` (10 s), `addServicesLabels` (default true), `addRoutersLabels` (default false) and `explicitBoundaries` (default 0.005 to 10 s). The page documents only `--metrics.otlp=true` as a CLI flag, so the endpoint may need a YAML static config; unverified. Source: https://doc.traefik.io/traefik/reference/install-configuration/observability/metrics/, read 2026-11-25, not pinned to v3.7.18.
- Metric: `traefik_service_request_duration_seconds` histogram, labels `code`, `method`, `protocol`, `service` where `service` has the form `name@provider` (same page). OpenObserve splits an OTLP histogram into `_bucket` (with an `le` label), `_sum` and `_count` streams (`O2 src/core/src/metrics/otlp.rs:993-1026`). The PromQL would be:

```
histogram_quantile(0.95, sum by (le, service) (rate(traefik_service_request_duration_seconds_bucket[5m]))) > 2
```

  with `promql_multi_alert: true`, `period: 10`. This is untested: the collector's receiver is at the node's service address, not necessarily loopback (`otlp.protocols.http.endpoint: ${NOMAD_ADDR_service}`), the `service` label's relation to the Nomad job name is unknown, and histogram handling is unverified. Traefik runs on the ingress node only (`placement: Node atheist`), host networked.

**Usable now: server spans from the app** (apps that export traces). The repo's own dashboard already computes p95 this way, in microseconds divided by 1000 (`services.json`, query with `approx_percentile_cont(duration, 0.95)`). Duration is microseconds: `end - start` nanoseconds divided by 1000 (`O2 src/core/src/traces/mod.rs:573-575`).

```sql
SELECT service_name, approx_percentile_cont(duration, 0.95) AS p95_us
FROM "default"
WHERE span_kind = '2'
  AND coalesce(http_route, '') NOT IN ('/api/health', '/healthz', '/api/sync')
GROUP BY service_name
HAVING approx_percentile_cont(duration, 0.95) > 2000000
```

`stream_type: "traces"`, `stream_name: "default"`, `period: 10`, `operator: ">="`, `threshold: 1`, `frequency: 1` or `5`, `silence: 60`. `span_kind = '2'` is a string compare, as in the dashboard (`services.json`). This measures time inside the app, not queueing at Traefik or on the network, and covers only apps that export traces. For "for 10 minutes" in the strict sense (every evaluation bad), add `pending_period_sec: 600`; with `period: 10` alone the alert means "the p95 of the last 10 minutes is over 2 s", which is what the rule's wording needs.

If `HAVING` with an aggregate fails, wrap it as in rule c.

## 5. Where the secret header lives

- Headers are part of the destination's endpoint struct (`O2 src/config/src/meta/destinations.rs:117`). For an alert destination, the table stores the whole `DestinationType` as one JSON column (`Set(json::to_value(destination_type)?)`, `O2 src/infra/src/table/destinations.rs:93,124`). No encryption or masking step is in that path; a search for `mask`, `redact`, `encrypt` and `secret` in `core/src/alerts/destinations.rs` and `db/src/alerts/destinations.rs` found nothing.
- `GET /api/{org}/alerts/destinations/{name}` returns `Destination::from(data)` with `headers: endpoint.headers` as stored (`O2 src/api/management/src/request/alerts/destinations.rs`, `get_destination`; `O2 src/api/management/src/models/destinations.rs:47`). The list endpoint maps the same way. So the token **is readable back**, in clear text, by any account that may read destinations, and it sits in the metadata database in the `openobserve-data` volume.

Design consequences for Alchemy (my inference, not from a source):

- Resource props hold an OpenBao reference (`KvKey`), never the token. Read the token at reconcile and send it as the header value.
- State must not store the token. Output may store a digest to detect drift, but a plain read-back also works: the API returns the value, so the resource can compare against OpenBao directly.
- Use a bot token with one channel's send rights only. Rotating it means a PUT of the destination.

## Failure handling

- A failed send leaves the alert's delivery state unchanged and the group re-qualifies at the next evaluation (`O2 src/core/src/alerts/scheduler/handlers.rs:505-515`, comment "delivery state advances ONLY on success"). A failed send is logged with `log::error!` in `send_http_notification`. Whether it also reaches the alert history (`GET /api/v2/{org}/alerts/history`, route at `router/mod.rs:1157`) is unverified.
- Tavern rate limits and slowmode return an error status, which counts as a failed send. The alert will try again at the next evaluation, not at once.

## Resource design notes for Alchemy

1. Three kinds of object, created in this order and deleted in the reverse order: template, destination, alert. All three use the same Basic-auth client as the dashboard (`signedIn`).
2. Template and destination are keyed by name: "read, then POST or PUT". Alert is keyed by the stored `id`; adopt by exact name on first run when state is empty.
3. Send `"enabled": true`, `"is_real_time": false`, and every unit in minutes (`period`, `frequency`, `silence`).
4. The SQL and PromQL texts are the alert's identity for drift checks: compare the fields Alchemy manages against `GET`, as `updated_at` is unverified as a stamp.
5. `ZO_SSRF_ALLOWED_HOSTS` for Tavern's host is a cartridge change that restarts OpenObserve; plan it with the switch.
6. A catalogue of rules should declare, per rule, which signal it needs, so a plan can fail early on a missing signal (Traefik metrics, app logs, app traces).

## Open items (unverified)

- Where Tavern is reached in production, and so whether `ZO_SSRF_ALLOWED_HOSTS` is needed.
- The role of `automation.default@sa.internal` on alerts, destinations and templates.
- Live stream names, label names and units for all four rules; no live query was run.
- `increase()` on a series that starts inside the window (extrapolation arithmetic).
- `HAVING` with an aggregate in OpenObserve SQL.
- Which Nomad nodes expose `nomad_nomad_job_summary_failed`.
- Whether `updated_at` changes on every alert write.
- Whether `/api/{org}/alerts/templates/preview` renders without sending.
- Traefik CLI flag for the OTLP endpoint, and the form of the `service` label for Nomad-provider routes.
- Whether apps set a `service_name` that matches their Nomad job name.

## Live check on a scratch server (2026-11-25)

I ran `openobserve/openobserve:v1.1.2` in a local container with a new service account (not root) and a local webhook sink, and Traefik v3.7.18 beside it. These results replace the source readings above where they differ.

- **Alert path.** `/api/v2/default/alerts` works. `/api/default/v2/alerts`, the spelling in the summary above, returns an empty body.
- **Rights.** A service account created through the API with default rights may create, update and delete templates, destinations and alerts.
- **Templates and destinations.** As read: POST returns `{"code":200,"id":...,"name":...}`; a second POST of the name gives 400; PUT of a missing name gives 404. `GET` of a destination returns the `Authorization` header in clear.
- **Alerts.**
  - Two POSTs of one name make two alerts with two ids. The name filter (`?folder=default&alert_name_substring=<name>`) lists both.
  - Create fails with 404 "Stream <name> not found" when the alert's `stream_name` holds no data yet. An alert on Traefik's stream can be created only after Traefik has pushed to it.
  - PUT of the full body returns "Alert Updated". `updated_at` stays `null` after the PUT, so it is no change stamp. `GET` returns the fields in the create body's own units (minutes), with defaults added (`cron`, `align_time`, `ignore_case` ...).
  - DELETE of a missing id gives 404.
- **Delete order.** A destination that an alert names gives 409 ("is used by 2 alerts"). A template that a destination names gives 409. Delete alert, then destination, then template.
- **SSRF guard.** A literal private IP is refused even when it is in `ZO_SSRF_ALLOWED_HOSTS`. An allowed host name passes. Sends to the allowed name go out.
- **Rendered body.** A custom template `{"message":{"body":"[{alert_status}] {alert_name}: {rows}"}}` with row template `{exported_job} restarted {value} times` posted valid JSON: `{"message":{"body":"[firing] restart_loop: giglist restarted 11.561074766666668 times\n..."}}` (that rule had no `round`), with `Authorization: Bearer ...` and `Content-Type: application/json`. A `"` in a label value arrived as `\\\"`: valid JSON, with a stray backslash in the text. The SQL rule posted `[firing] error_spike: tavern: 25 errors`.
- **PromQL.** `round`, `increase`, `delta`, `sum by` and `histogram_quantile` work. `increase()` gives fractions, so a message rounds it.
- **SQL.** `SELECT service_name, count(*) AS errors FROM "default" WHERE severity_number >= 17 GROUP BY service_name HAVING count(*) >= 20` returns only the groups over the limit.
- **Traefik over OTLP.** Traefik pushed to OpenObserve's `/api/default/v1/metrics`. The streams are `traefik_service_request_duration_seconds_bucket`, `_count`, `_sum`, `_min`, `_max`, plus `traefik_service_requests_total` and the byte counters. Bucket series carry `service` (such as `probe@file`), `code`, `method`, `le`, and resource attributes including `process_command_args`, which holds Traefik's whole command line. `histogram_quantile(0.95, sum by (service, le) (rate(traefik_service_request_duration_seconds_bucket[5m])))` returns one p95 per service.
- **Bad endpoint.** With the literal endpoint `http://${attr.unique.network.ip-address}:4318/v1/metrics`, Traefik logs "Unable to create OpenTelemetry meter provider" and keeps serving: `/ping` answers 200.

Still unverified: the preview endpoint (it needs a `definition` field I did not work out), live label names in production, and whether Nomad interpolates `${attr.unique.network.ip-address}` in task args.
