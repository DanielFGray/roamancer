# Tailscale Services: define, approve and serve without the admin console

Read on 2026-11-24. Sources are primary only: the Tailscale OpenAPI spec, the Tailscale docs, and the `tailscale/tailscale` source at tag `v1.98.10` (commit `36550d57f4a4055246ef7412f4e650a012a465f1`, cloned and read locally).
No API was called and no credential was used.

Short names for the sources:

- **spec**: https://api.tailscale.com/api/v2?outputOpenapi=true (the OpenAPI document behind https://tailscale.com/api). Its own description says the endpoints "are stable unless otherwise noted" but that "the OpenAPI spec used to generate this documentation is unstable".
- **svc-doc**: https://tailscale.com/docs/features/tailscale-services (older URL `tailscale.com/kb/1552/tailscale-services`).
- **trust-doc**: https://tailscale.com/docs/reference/trust-credentials
- **oauth-doc**: https://tailscale.com/docs/features/oauth-clients
- **wif-doc**: https://tailscale.com/docs/features/workload-identity-federation
- **src**: `tailscale/tailscale` at `v1.98.10`, https://github.com/tailscale/tailscale/tree/v1.98.10

## BLUF

1. **Endpoints.** Yes, the API has full Service CRUD. `PUT /tailnet/{tailnet}/services/{serviceName}` creates or updates. `GET` on the same path reads one. `GET /tailnet/{tailnet}/services` lists. `DELETE` on the one-Service path deletes. Body fields: `name`, `displayName`, `comment`, `ports` (`"tcp:443"`), `tags`, `addrs`. A new Service needs no address: `addrs` may be unset (or one IPv4), and the control plane assigns the IPv4 and IPv6.
2. **Approval.** Yes, by API. `POST /tailnet/{tailnet}/services/{serviceName}/device/{deviceId}/approved` with `{"approved": true}` approves a host. `GET` on the same path reads the status. `GET .../services/{serviceName}/devices` lists hosts and their approval level. `autoApprovers.services` also works. A wildcard such as `svc:*` is **unverified**: no primary source shows it. A documented way to cover many Services with one entry is a tag on each Service (`"tag:prod-service": ["tag:prod-infra"]`), set through the API `tags` field.
3. **Credentials.** An API access token, an OAuth client and a federated identity can all call these endpoints. Scopes are `services:read` (GET) and `services` (PUT, DELETE, and the host endpoints). The host endpoints also need `devices:core`, and a `devices:core` credential must carry at least one tag. API access tokens expire in 1 to 90 days. OAuth client secrets: the docs call trust credentials non-expiring "until it is revoked". OAuth access tokens last one hour. For an unattended program, use an OAuth client: `POST https://api.tailscale.com/api/v2/oauth/token`, client credentials grant. A federated identity needs an OIDC issuer, which a plain Linux host does not have.
4. **Define before advertise?** The docs say to define first. No primary source says what happens when a host advertises an undefined Service. **Unverified.** Design for define, then advertise.
5. **Operator user.** Yes for proxy handlers. The operator gets write access to the local API (`serve-config` POST and `prefs` PATCH). The one extra check, "must be root, or be an operator and able to run 'sudo tailscale'", only fires when the serve config holds a file or directory handler (`Path`) or a Unix socket. An HTTP proxy target does not trigger it. But the check scans the whole config, so one old file handler anywhere makes every operator write fail.
6. **Reading state.** `tailscale serve status --json` prints the raw `ipn.ServeConfig`. It has a top-level `Services` map keyed `svc:<name>`; each value has `TCP`, `Web` and `Tun`. `tailscale serve get-config --all` fails on a proxy target with a path. Cause: `net.SplitHostPort` on `ip:18081/path/` returns port `18081/path/`. No GitHub issue for this exact error was found. `main` still has the same code. Also, `get-config` needs a handler at `/`, so a Service that serves only a sub-path fails with "root handler not set". A proxy target with a path is supported by `tailscale serve` and by the proxy itself. Read `status --json`, not `get-config`.
7. **Removal order.** Drain, wait, `tailscale serve clear svc:<name>`, then API `DELETE`. The docs fix the order of drain and clear. Where the API delete goes is **unverified**: no source states it. Deleting last is the order that never leaves a host advertising a deleted Service. `clear` does nothing when the Service has no serve config, even if it is still advertised; use `drain` then.

## 1. Service endpoints

Source: spec, section "Services" (paths at spec lines 3536-3775).

| Method and path | Purpose | OAuth scope (spec) |
|---|---|---|
| `GET /tailnet/{tailnet}/services` | List all Services. Response: `{"vipServices": [VIPServiceInfo]}` | `services:read` |
| `GET /tailnet/{tailnet}/services/{serviceName}` | Get one Service | `services:read` |
| `PUT /tailnet/{tailnet}/services/{serviceName}` | "Update or create the specified Service" | `services` |
| `DELETE /tailnet/{tailnet}/services/{serviceName}` | Delete the Service | `services` |
| `GET /tailnet/{tailnet}/services/{serviceName}/devices` | List devices hosting the Service | `services`, `devices:core` |
| `GET` and `POST /tailnet/{tailnet}/services/{serviceName}/device/{deviceId}/approved` | Read or set approval of the Service on one device | `services`, `devices:core` |

Base URL: `https://api.tailscale.com/api/v2` (spec `servers`).

- `{tailnet}` may be `-`, "the default tailnet of the access token being used" (spec parameter `tailnet`, line 4057).
- `{serviceName}` "should be prefixed with `svc:`" and "should be unique across the tailnet, so names already used for a machine cannot be reused for a Service" (spec parameter `serviceName`, line 4435). The client side validates the name as `svc:` plus one DNS label (`tailcfg/tailcfg.go`, `ServiceName.Validate`, line 977, in src).

Create versus update (spec, `updateService`): when creating, the `name` in the body must equal the path `serviceName`. When updating, the path is the current name and the body `name` may rename the Service.

Body fields (spec schemas `VIPServiceInfo`, `VIPServiceInfoPut`, lines 6367-6434):

| Field | Type | Notes |
|---|---|---|
| `name` | string | `svc:example` |
| `displayName` | string, max 64 | optional |
| `comment` | string | optional |
| `ports` | string array | `"tcp:80"`, `"tcp:443"`. "The only supported protocol is `tcp` at this time. `do-not-validate` can be used to skip validation." |
| `tags` | string array | optional, `tag:example` |
| `addrs` | string array | PUT only. See below |

Addresses (spec `VIPServiceInfoPut.addrs`, line 6425): "For new Services: either unset or a single IPv4 to assign the Service. For existing Services: an IPv4 and an IPv6. The IPv4 can be updated, but not the IPv6." The GET schema says `addrs` is "the IPv4 followed by the IPv6". So a program need not send addresses; control assigns them. Whether a deleted and re-created Service gets the same addresses back: **unverified**.

Do the web routes need `ports: ["tcp:443"]`? The `tailscale serve --service=svc:x --https=443` example in svc-doc matches a Service defined with `tcp:443`. The spec does not say what validation compares the host's served ports to the Service `ports`; `do-not-validate` is the documented skip. **Unverified** beyond that.

## 2. Approving a host

API: yes. Spec `updateServiceDeviceApproval`: body `{"approved": boolean}`, response `VIPServiceApproval` with `approved` and `autoApproved` (lines 3738-3775, 6457). `listServiceHosts` returns `hosts[]` with `stableNodeID`, `approvalLevel` (`not-approved`, `approved:auto`, `approved:manual`) and `configured` (lines 3665-3700, 6435). `deviceId` is the device's ID from the devices API; the spec calls the stable node ID "the preferred identifier".

Policy: svc-doc, section "Set up automatic approval", shows

```json
"autoApprovers": {
  "services": {
    "svc:<service-name>": ["tag:server"],
    "tag:prod-service": ["tag:prod-infra"]
  }
}
```

and explains the second line as: hosts tagged `tag:prod-infra` can advertise and "automatically receive approval, for Tailscale Services with the tag `tag:prod-service`". The page also says "You can set auto-approval policies to enable certain clients, users, or tags to automatically advertise and approve new hosts for a specific Service or group of Services."

- `svc:*` wildcard: not mentioned in svc-doc or in the policy file reference (https://tailscale.com/docs/reference/syntax/policy-file; its only wildcard text concerns `user:*@domain`). The policy engine is not in the open source tree. **Unverified.**
- Tag route: set `"tags": ["tag:service"]` in the PUT body and put one `"tag:service": ["tag:server"]` entry in `autoApprovers.services`. This is the documented group form. Whether the Service tag must also appear in `tagOwners`: **unverified**.
- Fallback if auto-approval fails: call the `POST .../approved` endpoint after the host advertises. That needs `devices:core`, so the credential must carry a tag (trust-doc, `devices:core`: "You must select one or more tags when you create a credential with the `devices:core` scope").

## 3. Credentials

Spec "Authentication" (description lines 17-33), trust-doc, oauth-doc.

| Type | Lifetime | Fit for an unattended program |
|---|---|---|
| API access token (`tskey-api-`) | "can be set to expire in 1 to 90 days"; acts with the owning user's permissions and is not scoped | Poor. Needs renewal by a person every 90 days at most, tied to a user |
| OAuth client (`tskey-client-`) | Trust credentials "don't expire" (spec). trust-doc: the secret is "long-lived" and "can be used to generate access tokens indefinitely until it is revoked". Access tokens last one hour (oauth-doc: "An API access token expires after one hour", "cannot be modified") | Best fit. Scoped, not tied to a user |
| Federated identity | No stored secret; needs an OIDC JWT from a trusted issuer (wif-doc) | Only if the host can get an OIDC token. A bare Linux host cannot |

Whether OAuth client secrets have an optional expiry date: the docs read do not say; the statements above say they do not expire. Treat "no expiry" as the documented behaviour.

Scopes (trust-doc, scope list):

- `services:read`: `GET /tailnet/{tailnet}/services` and `.../services/{serviceName}`.
- `services`: includes the `services:read` endpoints, plus `PUT` and `DELETE` on `.../services/{serviceName}`, `GET .../devices`, and `GET`/`POST .../device/{deviceId}/approved`. trust-doc: "`devices:core` is required for the device endpoints."
- A minimal credential for define-and-delete: `services`. For approval by API: `services` + `devices:core` + at least one tag.

Token request (oauth-doc, "Tailscale OAuth token endpoint"): `POST https://api.tailscale.com/api/v2/oauth/token`, "OAuth 2.0 client credentials grant" request format, with `client_id` and `client_secret`. Optional `scope` and `tags` parameters are space-delimited lists. The client "must have permission to grant the requested scopes and tags". Example from the page:

```sh
curl -d "client_id=${OAUTH_CLIENT_ID}" -d "client_secret=${OAUTH_CLIENT_SECRET}" \
     "https://api.tailscale.com/api/v2/oauth/token"
```

The response has `access_token`, `token_type`, `expires_in`, `scope`. Use the token as `Authorization: Bearer <token>`. Request a new token before the hour ends.

## 4. Define before advertise

- svc-doc, "Get started": "you need to define a Service through the admin console, configure an endpoint on a device (the host) in a tailnet, then advertise the endpoint." Step 1 is "Define a Tailscale Service"; step 2 "Configure a Service host".
- Client behaviour: `tailscale serve --service=...` calls `addServiceToPrefs` (src `cmd/tailscale/cli/serve_v2.go:518`, function at `:562`), which adds the name to `Prefs.AdvertiseServices` (`ipn/prefs.go:208`). The CLI never contacts the Services API, so the client does not require the Service to exist. The CLI then reads the Service's IPs from the node capability `NodeAttrServiceHost` (`serve_v2.go:1002`) and, if they are missing, prints `msgServiceWaitingApproval`; the code comment says this "usually means the service hasn't been added to prefs and sent to control yet".
- Whether control creates, rejects, or ignores an advertisement for an undefined Service: no primary source found. **Unverified.** Your hand test used console-defined Services, so it does not answer this either.
- Safe design: PUT the Service first, then run `tailscale serve --service=...`.

## 5. Operator user permissions (src, v1.98.10)

- `ipn/ipnserver/server.go:336-353`, `actor.Permissions`: on a Unix socket, `read=true`, `write = !IsReadonlyConn(operatorUID)`.
- `ipn/ipnauth/ipnauth.go:166-208`, `IsReadonlyConn`: write is allowed for root, for the same non-root uid as the daemon, and for the configured operator (`operatorUID != "" && uid == operatorUID`, line 195).
- `ipn/localapi/serve.go:36-45`: `GET serve-config` needs `PermitRead`; `POST` needs `PermitWrite`. The operator has both.
- `ipn/localapi/localapi.go:962-973`: `PATCH prefs` needs `PermitWrite`. `tailscale serve --service`, `drain`, `advertise` and `clear` all use these two (via `EditPrefs` and `SetServeConfig`, `serve_v2.go:562-643`). `checkEditPrefsAccessLocked` (`ipn/ipnlocal/local.go:4555`) does not restrict `AdvertiseServices`.
- Extra check, `ipn/localapi/serve.go:93-110`: when `configIn.HasPathHandler()` (any `HTTPHandler.Path`, the file or directory field, `ipn/serve.go:166`, including inside `Services`) or `IsServingUnixAny()`, the caller must be a local admin. On Linux that means root, or the operator who can also run `sudo tailscale` (`ipn/ipnserver/actor.go:210-262`, `connIsLocalAdmin`). Proxy targets go in `HTTPHandler.Proxy`, so `http://<ip>:18081/<path>/` does not trigger it. Because the check looks at the whole submitted config, any file-path or Unix-socket handler already present blocks every operator change until root removes it.
- CLI precondition: `service hosts must be tagged nodes` (`serve_v2.go:484-485`). `cynic` is tagged, so this passes.
- Not tested live. The operator-only run of `serve --service` and `clear` is read from source only.

## 6. Reading what the host serves

`tailscale serve status --json` (`cmd/tailscale/cli/serve_legacy.go:616-625`) marshals the `ipn.ServeConfig` (`GetServeConfig`) as indented JSON. Shape (`ipn/serve.go:36-62`, `ServiceConfig`):

```json
{
  "Services": {
    "svc:<name>": {
      "TCP": { "443": { "HTTPS": true } },
      "Web": {
        "<name>.<tailnet>.ts.net:443": {
          "Handlers": { "/": { "Proxy": "http://<ip>:18081/<path>/" } }
        }
      },
      "Tun": false
    }
  }
}
```

`Web` keys are `$SNI_NAME:$PORT`; handlers are keyed by mount point. The example above is assembled from the Go types and from issue https://github.com/tailscale/tailscale/issues/18289 (read 2026-11-24), which shows a real `status --json` with a top-level `Services` map. Exact field presence for an HTTPS proxy Service was not run, so treat the JSON sample as derived from the types, not captured.

Status caveats:

- Plain `tailscale serve status` prints "No serve config" for Services-only config; only `--json` shows them (issue #18289, closed; docs for `serve` say the two "return different information": https://tailscale.com/docs/reference/tailscale-cli/serve).
- The same docs page suggests `get-config --all` to list Services.
- A pull request (https://github.com/tailscale/tailscale/pull/20391, open, read 2026-11-24) would add a warning that `serve status --json` "is really Tailscale's internal runtime representation of the serve config". The JSON may change shape. Pin tests to the fields above.
- Advertisement state is separate: `Prefs.AdvertiseServices` (`tailscale debug prefs`, or localapi `GET prefs`) and `tailscale status --json | jq '.Self.CapMap."service-host"'` (svc-doc, "Validate your Service").

`get-config --all` failure (`parse port "18081/_tailnet/forgejo/"`):

- Cause, `cmd/tailscale/cli/serve_v2.go:739-748` (v1.98.10): for a proxy handler, the code does `strings.Cut(proxy, "://")`, then `net.SplitHostPort(rest)` where `rest` is `ip:18081/_tailnet/forgejo/`. `SplitHostPort` splits at the last colon, so the port string is `18081/_tailnet/forgejo/`, and `strconv.ParseUint` fails with exactly your message. The format is `service %q: parse port %q: %w`.
- Second failure, `serve_v2.go:722-727`: `get-config` requires `Handlers["/"]`; a Service with only sub-path handlers returns `root handler not set`.
- Known bug? A GitHub search (2026-11-24, `repo:tailscale/tailscale` for "get-config") found related open issues, none for this error: https://github.com/tailscale/tailscale/issues/18675 (Unix socket breaks `get-config`, open), https://github.com/tailscale/tailscale/issues/18381 (`set-config` registers services as http), https://github.com/tailscale/tailscale/issues/20683. `main` handles `unix:` targets but still calls `SplitHostPort(rest)` on other proxy URLs (raw `main` file read 2026-11-24). So it is a bug in 1.98.10 and not fixed on `main`. No issue was filed for the path case that I could find; I did not file one (outside our projects).
- Path in proxy target is supported where it matters: `ipn.ExpandProxyTargetValue` (`ipn/serve.go:757-830`) keeps the URL path (`return u.String()`), and the reverse proxy joins the proxy path onto the outgoing request (`ipn/ipnlocal/serve.go:941-955`, `r.SetURL(rp.url)`). Only `get-config` cannot render it.
- Not live-tested here: whether the mount prefix is stripped before joining. Proxy behaviour is from reading the code at `ipn/ipnlocal/serve.go:943-955`.
- Recommendation: use `serve status --json` for the read, or keep the desired state in your own store and compare. Do not use `get-config` for Services with a path in the target.

## 7. Removing a Service

Sources: svc-doc sections "Drain a host", "Remove a host configuration", "Remove all endpoint mappings for a Service"; src `serve_v2.go:619-643`.

1. `tailscale serve drain svc:<name>`: removes the name from `Prefs.AdvertiseServices` only (`runServeDrain`, `serve_v2.go:603-617`). The serve config stays. New connections stop; existing ones finish. svc-doc: "Do not remove an endpoint configuration before draining it. Doing so abruptly ends all connections."
2. Wait for connections to close (no timing is given).
3. `tailscale serve clear svc:<name>`: deletes the Service from the serve config and removes it from `AdvertiseServices` (`runServeClear`). Caveat at `serve_v2.go:635-637`: if `svc:<name>` is not in the serve config, `clear` logs "nothing to clear" and returns early, without touching `AdvertiseServices`. Use `drain` for a Service that is advertised but has no config.
4. API `DELETE /tailnet/{tailnet}/services/{name}` once no host advertises it. The sources do not state what the API does if hosts still advertise the Service, or what the host then sees. **Unverified.** Order 1-4 avoids the question.
5. Check with `GET .../services/{name}/devices` before the delete if you want proof that no host remains.

The per-endpoint removal form (`tailscale serve --service=svc:x --https=443 --set-path /p off`, `serve_v2.go:1428-1470`) fails with "service does not exist" when the Service has no config and "handler does not exist" when the mount is missing.

## Gaps (primary sources do not answer)

- Does advertising an undefined Service create it, fail, or wait? (Q4)
- Is `svc:*` valid in `autoApprovers.services`? (Q2)
- Does the Service `tags` entry need a `tagOwners` line? (Q2)
- Does API `DELETE` refuse while hosts advertise? Do re-created Services get the same IPs? (Q1, Q7)
- Exact JSON `serve status --json` emits for an HTTPS proxy Service on 1.98.10 (derived from types, not captured).
- Whether OAuth client secrets can carry an expiry date (docs say they do not expire).
- Rate limits and error bodies of the Services endpoints (the spec lists 400, 403, 404, 500, 504 only).
