# Forgejo Actions OIDC tokens as the login for OpenBao

Research date: 2026-11-24. Research only. Nothing here is built or decided.

Question: can a Forgejo Actions job get a short-lived OpenBao token through OIDC (OpenBao's JWT auth method), with no long-lived token stored in Forgejo or the runner? This settles the open item in `docs/research/platform-simplification.md` (Recommendation, item 4).

## Terms

- **ID token.** A signed JWT (JSON Web Token, a signed JSON document) that says who a job is. Forgejo signs it. Another system checks the signature.
- **OIDC.** OpenID Connect. The rules for ID tokens, and for a discovery document that tells a checker where the signing keys are.
- **Discovery document.** The JSON at `<issuer>/.well-known/openid-configuration`. It names the issuer and the key-set URL.
- **JWKS.** JSON Web Key Set. The public signing keys, as JSON, at a URL.
- **Claim.** One field inside the JWT, such as `ref` or `sub`.
- **Issuer (`iss`).** The claim that names who signed the token.
- **Audience (`aud`).** The claim that names who the token is for.
- **Bound claim.** An OpenBao role rule: the token is accepted only if the named claim has the named value.
- **Fork pull request.** A pull request whose source branch lives in another repository.

## Bottom line

- Yes. Forgejo Actions issues ID tokens. The feature shipped in Forgejo v15.0.0 (2026-04-16), the first LTS (long-term support) line, and is in v16 and v17. Today's releases are v17.0.2 and v15.0.12 (both 2026-11-18). Forgejo runner v12.5.0 (2026-01-08) was the first runner with it; the runner has no setting for it. A workflow turns it on with `enable-openid-connect: true`. Nothing marks it experimental.
- Forgejo serves a discovery document and a JWKS under `<ROOT_URL>/api/actions/.well-known/`. OpenBao's `jwt` auth method can use them (`jwks_url` or `oidc_discovery_url`). Only OpenBao needs to reach Forgejo. It needs no public internet, so a tailnet-only Forgejo on the same host works. I did not test it against a live host.
- The token carries `repository`, `repository_id`, `ref`, `ref_type`, `event_name`, `sha`, `workflow`, `workflow_ref`, `actor`, `run_id` and more. It has no `environment` claim. A role can bind one repository and one branch (`ref = refs/heads/main`) and one workflow file (`workflow_ref`). It cannot bind one commit or one tree: `sha` changes with every run. **`ref_protected` is always `"false"`** (a hard-coded value, open issue), so "protected branch" cannot be checked from the token.
- Fork pull requests get no token for the `pull_request` event. They do get one for `pull_request_target`, and that token looks like a push to the base branch (`sub` ends in `refs/heads/main`). The role must bind `event_name` to `push` to close this.
- The audience is chosen by the job (`?audience=` on the request). It is not a security boundary. The boundary is the bound claims, so bind the immutable `repository_id`, not only the name or `sub`.
- Result: the design holds. Stored at rest after setup: only public material (the JWKS URL and OpenBao roles). The Forgejo signing key stays inside Forgejo's data directory and must be backed up with it. The Forgejo workflow holds no secret. Gitea merged the same feature on 2026-10-18 but has not released it. Woodpecker has none.

## 1. Does Forgejo issue ID tokens to jobs?

Yes. Facts, each with its source:

- **Version.** PR #10481 "add OIDC workload identity federation support" merged 2026-01-15 with milestone "Forgejo v15.0.0". The v15.0.0 release notes list it. v15.0.0 was published 2026-04-16.
- **Status.** The user docs describe it as a normal feature with a page of its own ("Forgejo Actions | Security OpenID Connect"). The docs name AWS, GCP, Azure and Tailscale as tested systems. Nothing says "experimental". OpenBao is not on that list. OpenBao's own docs do not mention Forgejo either.
- **Hardening that matters.** PR #12030 (merged 2026-04-08, backported to v15.0 as #12038, in the v15.0.0 notes) fixed a flaw: the `/idtoken` endpoint did not check that the job had `enable-openid-connect: true`. Quote from the PR: "it's possible to retrieve a JWT in a forked pull request." Run v15.0.0 or later, never an earlier build of the feature.
- **Sub-path fix.** PR #15270 (backport #15284, merged 2026-11-17) fixes a doubled sub-path in `ACTIONS_ID_TOKEN_REQUEST_URL`. It matters only when Forgejo is served below a path prefix. It is in v17.0.2. I did not check whether v15.0.12 has it.
- **Runner.** The runner side is PR #1232 in `forgejo/runner`, merged 2026-01-07. The first release that lists it is v12.5.0 (2026-01-08). The runner exports the two variables from the task context. It has no setting to turn on. Current runner: v13.2.2 (2026-11-19).
- **Names differ from GitHub.** There is no `permissions: id-token: write`. A workflow sets `enable-openid-connect: true` at workflow level or job level. Then the runner sets `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. The same two variable names as GitHub. The URL already contains a query string, so `&audience=...` appends the same way.
- **Request.** From the docs: `curl -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=exampleCustomAudience"`. The reply is JSON with the token in `value`.
- **Lifetime.** `[actions] ID_TOKEN_EXPIRATION_TIME` defaults to 3600 seconds (`custom/conf/app.example.ini`). The request token only works while the task is running (`routers/api/actions/id_token.go`: `task.Status != actions.StatusRunning` is an error). So a leaked request token is dead when the job ends.
- **Signing key.** `ID_TOKEN_SIGNING_ALGORITHM` defaults to RS256. `ID_TOKEN_SIGNING_PRIVATE_KEY_FILE` defaults to `actions_id_token/private.pem` under `APP_DATA_PATH`. If the file does not exist, Forgejo makes one. The key file is the one secret in this design. It stays on Forgejo's volume. It must be in the Forgejo backup, or a restored host would sign with a new key and every OpenBao role would fail until OpenBao refetches the JWKS. The JWKS holds one key. I found no rotation feature for this key. Not confirmed: how OpenBao reacts to a changed key (see section 3).

## 2. Issuer, audience and claims

Source: the OIDC page in the Forgejo docs, checked against `services/actions/auth.go` and `routers/api/actions/id_token.go` on the `forgejo` branch (checked 2026-11-24).

**Issuer.** `[forgejo instance URL]/api/actions`, for example `https://forge.example/api/actions`. The instance URL is `ROOT_URL`. Open issue #14130 asks for an issuer that is independent of `ROOT_URL`; it is not built.

**Audience.** The job chooses it with `&audience=<value>`. The default is `[ROOT_URL][repository owner]`, for example `https://forge.example/apps`. Any job can ask for any audience. So `bound_audiences` only prevents mix-ups; it does not stop a job in another repository from minting a token for your audience.

**Subject (`sub`).**

- `pull_request` event: `repo:<repository>:pull_request`.
- Every other event: `repo:<repository>:ref:<ref>`.
- `<repository>` is `owner/name` for repositories that enabled Actions before Forgejo 16, and `owner-<ownerID>/name-<repoID>` after. Issue #12650 (open) reports that an unrelated settings change (turning the package registry on) can flip a repository to the new form without warning. A role that binds `sub` can then break. Bind the claims in the next list instead.

**Claims in the token body** (docs table; `head_ref` is in the source but not in the docs table):

| Claim | Meaning |
|---|---|
| `repository`, `repository_id` | `owner/name`, and the immutable numeric id |
| `repository_owner`, `repository_owner_id` | owner name, and immutable numeric id |
| `ref`, `ref_type` | full ref such as `refs/heads/main`; `branch` or `tag` |
| `ref_protected` | the string `"true"` or `"false"`; see below |
| `event_name` | `push`, `pull_request`, `pull_request_target`, `workflow_dispatch`, `schedule`, ... |
| `sha` | commit that triggered the run |
| `workflow`, `workflow_ref` | workflow file name; `owner/repo/.forgejo/workflows/x.yml@<ref>` |
| `actor`, `actor_id` | the user who triggered the run, and immutable id |
| `base_ref`, `head_ref` | pull request base and head branch |
| `run_id`, `run_number`, `run_attempt` | run counters |

There is no `environment` claim. Forgejo has no deployment-environment feature that feeds a claim.

**Can a claim bind one branch, one protected branch, one commit?**

- One branch: yes. `ref = refs/heads/main` plus `event_name = push` plus `repository_id`.
- One workflow file: yes. `workflow_ref = apps/tavern/.forgejo/workflows/deploy.yml@refs/heads/main`. The workflow file is read from that same ref, so anyone who can push to `main` of that repository can edit the file and still match. The real boundary is who can push to `main`. Use Forgejo branch protection for that. It is a Forgejo setting, not a claim OpenBao can see.
- One protected branch: no. `services/actions/context.go` sets `gitContext["ref_protected"] = false` with no lookup. Issue #13759 (open) reports it. PR #13769 ("honor branch protection in `ref_protected`") was closed without merge. The Gitea equivalent was merged (Gitea PR #38852).
- One commit or one tree: no. `sha` is new on every run, so a static role cannot name it. A tree hash is not a claim at all. If the platform must tie a deploy to a signed-off tree (`docs/design/continuous-deployment.md`), the job must send the tree to a checker that has its own record; the token proves only "this run of this workflow on this ref".

**Fork pull requests.** In `services/actions/task.go` the token is turned off when `run.IsForkPullRequest && run.TriggerEvent != pull_request_target`. The docs say the same: "This setting is disabled for pull_request events from forked repositories." So:

- `pull_request` from a fork: no token.
- `pull_request_target` from a fork: a token is issued. The workflow runs in the base repository's context. `ref` is set to the base branch (`services/actions/context.go`: "ref and sha need to be set according to the base of pull request"), so `sub` reads `repo:...:ref:refs/heads/main`. A role bound only to `sub` or `ref` would accept it. `event_name` is `pull_request_target` in the token, so `event_name = push` rejects it. The docs also warn that untrusted code in such a workflow "may leak these variables and request OIDC ID tokens".
- Same-repository pull request: a token is issued. `sub` ends in `:pull_request`, `ref` is `refs/pull/<n>/merge`. A `main`-only role rejects it.

## 3. Discovery document and key set

Both exist. From `routers/api/actions/oidc.go` and `routers/init.go` (the router is mounted at `/api/actions` when Actions is on):

- `GET <ROOT_URL>/api/actions/.well-known/openid-configuration` returns `issuer`, `jwks_uri`, `subject_types_supported`, `response_types_supported`, `claims_supported`, `id_token_signing_alg_values_supported`, `scopes_supported`.
- `GET <ROOT_URL>/api/actions/.well-known/keys` returns the JWKS. One key.
- PR #10481 describes both endpoints "underneath the /api/actions route". The docs say the issuer is `[instance URL]/api/actions`. The two sources agree.
- Both endpoints need no login.

**OpenBao side.** The `jwt` method takes exactly one of three: `oidc_discovery_url`, `jwks_url`, `jwt_validation_pubkeys`. For discovery, give the base URL without `.well-known/openid-configuration`: `https://forge.example/api/actions`. OpenBao's docs say that with discovery "OIDC validation criteria (e.g. iss, aud, etc.) will be applied". With `jwks_url`, set `bound_issuer` yourself to get the `iss` check.

**Tailnet only, OpenBao and Forgejo on one host.**

- OpenBao is the only party that fetches the JWKS. Forgejo calls nobody. So no public internet is needed. This is different from AWS, which fetches the issuer from the public internet and so cannot trust a private Forgejo (issue #14130 is that exact complaint).
- `iss` is built from `ROOT_URL`. If `ROOT_URL` is the tailnet name, `iss` is the tailnet name. OpenBao must reach a URL for the JWKS. Two ways:
  1. `oidc_discovery_url = <ROOT_URL>/api/actions`. OpenBao must reach the tailnet name and trust its certificate (`oidc_discovery_ca_pem` if needed).
  2. `jwks_url = http://127.0.0.1:<port>/api/actions/.well-known/keys` plus `bound_issuer = <ROOT_URL>/api/actions`. This matches how `nixos/cynic/openbao-platform.sh` configures the `jwt-nomad` mount today (`jwks_url=http://127.0.0.1:4646/.well-known/jwks.json`). It avoids TLS and tailnet DNS from OpenBao.
- The `jwt` auth config is per mount, and one mount holds one verification method. Forgejo needs its own mount (for example `jwt-forgejo`). It cannot share `jwt-nomad`.
- Not confirmed: a live login on cynic. Not confirmed: how fast OpenBao picks up a changed Forgejo key (the docs do not say whether the key set is cached). I looked only at the OpenBao JWT docs and API page, not the Go source.
- A mismatch between `ROOT_URL` and the name Forgejo is reached by (for example a Nomad route name) makes `iss` differ from the URL OpenBao fetches. Set `bound_issuer` to the `iss` value actually inside a token.

## 4. OpenBao role that scopes a login to one app's deploy

Source: OpenBao docs, "JWT/OIDC auth method" and "JWT/OIDC API" (OpenBao v2.7.3, 2026-11-19, is the current release; I did not check which version cynic runs, `flake.lock` pins it).

**Parameters.**

| Parameter | What it does here |
|---|---|
| `role_type=jwt` | Direct JWT login. The default is `oidc`, which needs a browser flow. Always set `jwt`. |
| `bound_audiences` | List. The token's `aud` must match one. Needs at least one of `bound_audiences`, `bound_subject`, `bound_claims` or `token_bound_cidrs` for a `jwt` role. |
| `bound_claims` | Map of claim to required value. A list value means "one of". Values are strings unless `bound_claims_type` is set. |
| `bound_claims_type` | `string` (default, exact match) or `glob` (`*` matches any run of characters). |
| `bound_subject` | The `sub` must equal this. Avoid it (section 2: format can change). |
| `user_claim` | Required. The claim that names the identity entity. Must be a string. |
| `token_policies` | Policies on the resulting token. |
| `token_ttl`, `token_max_ttl` | Incremental and maximum lifetime of the OpenBao token. Independent of the 3600 s ID-token life. |
| `token_explicit_max_ttl` | Hard cap, even with renewals. |
| `token_num_uses` | Maximum uses. 0 is unlimited. The docs say a token that must create child tokens needs 0. |
| `token_bound_cidrs` | The login must come from, and the token only works from, these networks. |
| `token_no_default_policy` | Leave out the `default` policy. |

Notes on these:

- The ID token is valid for up to an hour and can be replayed to `login` many times. `token_num_uses` limits the OpenBao token, not the JWT. I found no replay (`jti`) check in the OpenBao docs. Not confirmed.
- `token_bound_cidrs` checks the client address OpenBao sees. A job in a rootless Podman container may arrive from a bridge address. Not confirmed on cynic; test before relying on it.
- The CLI cannot set a map such as `bound_claims` one key at a time. Write the role as one JSON object.

**Worked example: app `tavern`, branch `main` only.** `<TAVERN_REPO_ID>` is the numeric id from `GET /api/v1/repos/apps/tavern` on Forgejo (field `id`). The names `jwt-forgejo` and `tavern-deploy` are examples.

```sh
# One mount for Forgejo. A mount holds one verification method.
bao auth enable -path=jwt-forgejo jwt
bao write auth/jwt-forgejo/config \
  jwks_url=http://127.0.0.1:3000/api/actions/.well-known/keys \
  bound_issuer=https://forge.example.ts.net/api/actions \
  jwt_supported_algs=RS256 \
  default_role=

bao write auth/jwt-forgejo/role/tavern-main - <<'EOF'
{
  "role_type": "jwt",
  "user_claim": "repository_id",
  "bound_audiences": ["openbao-deploy"],
  "bound_claims": {
    "repository_owner": "apps",
    "repository_id": "<TAVERN_REPO_ID>",
    "ref": "refs/heads/main",
    "ref_type": "branch",
    "event_name": "push",
    "workflow_ref": "apps/tavern/.forgejo/workflows/deploy.yml@refs/heads/main"
  },
  "token_policies": ["tavern-deploy"],
  "token_no_default_policy": true,
  "token_ttl": "10m",
  "token_max_ttl": "20m",
  "token_bound_cidrs": ["<runner address range>"]
}
EOF
```

Each key does this: the repository is checked by immutable id (a renamed or re-created repository cannot match), the ref and event close fork and pull-request paths, `workflow_ref` pins the one workflow file, and the audience is a value only the deploy workflow asks for. For several workflow files use `"bound_claims_type": "glob"` and `"workflow_ref": "apps/tavern/.forgejo/workflows/*@refs/heads/main"`. With `glob`, every value in the map is read as a glob, so none of the values above may contain a stray `*`.

The workflow:

```yaml
on:
  push:
    branches: [main]
enable-openid-connect: true
jobs:
  deploy:
    runs-on: docker
    steps:
      - run: |
          jwt=$(curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
                "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=openbao-deploy" | jq -r .value)
          export BAO_TOKEN=$(bao write -field=token auth/jwt-forgejo/login role=tavern-main jwt="$jwt")
```

The policy `tavern-deploy` holds what `tavern` may do; it follows the existing narrow-token rules in `docs/design/narrow-job-token.md` (no `sys/policies`, no auth roles, no `sudo`).

**OpenBao vs Vault, from the OpenBao pages only.** I did not read HashiCorp's pages, so I cannot say which items below are new in OpenBao.

- The OpenBao API page lists `bound_claims_type` (`glob`), `token_policies_template_claims` (policy names built from claims by template), `oidc_disable_confirmation`, `skip_jwks_validation`, and a set of CEL roles (`auth/jwt/cel/roles`, roles written as Common Expression Language programs) beside the usual roles. A CEL role could express "repository id X and ref main" in one expression. I did not test it; the plain role above is enough.
- CLI is `bao`, the token header on the API is still `X-Vault-Token` (the page's own samples).
- Not confirmed: whether any of the above is missing from Vault.

## 5. If Forgejo lacked it: Gitea, Woodpecker, and workarounds

Forgejo has it, so these are only for comparison.

**Gitea.** Issue #26383 "Gitea as an OIDC IdP for Actions" closed 2026-10-18. PR #39052 "enhance(actions): add OIDC workload identity support" merged 2026-10-18 into `main` with milestone 29.0.0. The PR text: jobs declaring `id-token: write` get tokens; the issuer is `/api/actions/oidc` with discovery and JWKS; "default permissions and fork pull requests never get it". The newest release as of today is v28.4.0 (2026-11-15). The merge commit is not an ancestor of v28.4.0 (GitHub compare returns "diverged"). So it is unreleased. Gitea's `ref_protected` support (PR #38852) is in 28.0.0.

**Woodpecker.** Not available. Issue #1126 "Add and expose job/trigger context as a JWT" is closed. Issue #4837 "Workload identities for pipelines" was closed 2025-02-25 as a duplicate of #1126 and #368. Issue #368 ("Inject bot / api token as environment variable") is still open. PR #7069 ("pipeline token") was closed without merge. The `main` tree has only `server/rpc/jwt_manager.go` (agent to server auth, not a job token). Latest release v3.20.1 (2026-10-29). I found no docs page on ID tokens.

**Workarounds, ranked by what stays stored at rest** (my ranking, from the facts above; best first):

1. **Forgejo OIDC (this document).** At rest: Forgejo's signing key inside Forgejo's volume; public JWKS URL in OpenBao. No secret in the forge secrets store, none on the runner.
2. **Nomad workload identity of the runner job.** Cynic already has the `jwt-nomad` mount. If the runner is a Nomad job, it gets a short-lived Nomad identity with no stored secret. But the identity names the runner, not the repository or branch. Every job on that runner would share one OpenBao role. This loses the per-app, per-branch scope. It would need a broker to add it.
3. **Token broker.** A small service on cynic that checks the caller (a Forgejo job token against the Forgejo API) and asks OpenBao for a token. At rest: the broker's own OpenBao credential, which is a long-lived credential in a new place, plus code we would write and own. This rebuilds what Forgejo's OIDC already does.
4. **AppRole with a response-wrapped `secret_id`.** AppRole is OpenBao's machine login (`role_id` plus `secret_id`). Response wrapping returns a single-use token that unwraps to the `secret_id`. At rest: the `role_id` (not a secret by itself). But something that holds an OpenBao login must mint each wrapped `secret_id` before the job starts. That is a stored credential again, one step back. I did not re-read the AppRole docs for this; the claim is general knowledge, not confirmed here.
5. **Forgejo's own OAuth2 provider.** Forgejo can act as an OIDC provider for users. Its flow is a browser login with a client secret. A job has no browser. The client secret would sit in the forge or runner. It does not fit a job. I did not test it.
6. **A static OpenBao token in a Forgejo secret.** At rest: a long-lived token in Forgejo's database. This is the thing the question wants to avoid.

## Local facts

- No Forgejo image tag or version is pinned anywhere under `nixos/`, `platform/` or `flake.lock`. `docs/design/forge-releases.md` plans Forgejo as a Nomad job (`platform-forge`) on the tailnet only. `docs/research/platform-simplification.md` cites v17.0.2 (latest) and v15.0.12 (LTS). Both have OIDC for Actions. v15.0.0 is the first version that does.
- Actions stays off the release path (`docs/design/forge-releases.md` gives four reasons). OIDC does not change those four. It answers only how a job logs in to OpenBao if Actions runs deploy jobs.
- A runner must reach OpenBao to do the login. The forge-releases design notes that a runner needs "a new opening" to reach Forgejo; this adds one to OpenBao.

## Not confirmed

- A live login from a Forgejo job to OpenBao on cynic (no live host touched, by rule).
- Which OpenBao version cynic runs.
- Whether OpenBao caches the JWKS and how it reacts when Forgejo's key changes. Forgejo's JWKS holds one key and I found no rotation procedure for the ID-token key.
- Whether v15.0.12 contains the sub-path fix (#15270). I checked only v17.0.2.
- That `token_bound_cidrs` sees a useful address from a rootless Podman job.
- OpenBao vs Vault differences. I did not read Vault's docs.
- AppRole response-wrapping details (not re-read).
- The Forgejo "JWT Key Management and Rotation" admin page did not return text I could use (its body was empty after tag stripping), so key rotation is unconfirmed.

## Sources

Forgejo
- https://forgejo.org/docs/latest/user/actions/security-openid-connect/ (OIDC page, fetched 2026-11-24)
- https://forgejo.org/docs/latest/user/actions/reference/ (`enable-openid-connect`, pull request notes)
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/routers/api/actions/oidc.go
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/routers/api/actions/id_token.go
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/services/actions/auth.go
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/services/actions/task.go
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/services/actions/context.go
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/routers/init.go
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/custom/conf/app.example.ini (`ID_TOKEN_*`)
- https://codeberg.org/forgejo/forgejo/pulls/10481 (feature, milestone v15.0.0)
- https://codeberg.org/forgejo/forgejo/pulls/12030 and /12038 (token only when enabled; fork risk)
- https://codeberg.org/forgejo/forgejo/pulls/15270 and /15284 (sub-path fix)
- https://codeberg.org/forgejo/forgejo/pulls/13769 (closed, not merged)
- https://codeberg.org/forgejo/forgejo/issues/13759 (`ref_protected` always false)
- https://codeberg.org/forgejo/forgejo/issues/14130 (issuer tied to ROOT_URL)
- https://codeberg.org/forgejo/forgejo/issues/12650 (`sub` format can change)
- https://codeberg.org/forgejo/forgejo/src/branch/forgejo/release-notes-published/15.0.0.md
- https://code.forgejo.org/forgejo/runner/pulls/1232 and https://code.forgejo.org/forgejo/runner/releases (v12.5.0, v13.2.2)

OpenBao
- https://openbao.org/docs/auth/jwt/
- https://openbao.org/docs/api/auth/jwt/
- https://github.com/openbao/openbao/releases (v2.7.3)

Gitea
- https://github.com/go-gitea/gitea/pull/39052
- https://github.com/go-gitea/gitea/issues/26383
- https://github.com/go-gitea/gitea/pull/38852
- https://github.com/go-gitea/gitea/releases (v28.4.0)

Woodpecker
- https://github.com/woodpecker-ci/woodpecker/issues/1126
- https://github.com/woodpecker-ci/woodpecker/issues/4837
- https://github.com/woodpecker-ci/woodpecker/issues/368
- https://github.com/woodpecker-ci/woodpecker/pull/7069
- https://github.com/woodpecker-ci/woodpecker/releases (v3.20.1)

Local
- `docs/research/platform-simplification.md`, `docs/design/forge-releases.md`, `docs/design/narrow-job-token.md`, `nixos/cynic/openbao-platform.sh`
