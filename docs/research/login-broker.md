# Login broker: buy an identity server or build one

Researched 2026-11-19. Source checks used each project's own docs, source code and GitHub release lists. "Not confirmed" means I looked and did not find proof either way.

## Bottom line

Build a thin broker on `node-oidc-provider`, a certified OpenID Connect library. Do not run a full identity server.

Reason: only the library and Ory Hydra give us per-site (pairwise) subject ids that we can also compute offline for the one-time rewrite. Of the two, the library keeps the broker as one small Effect service we own. No off-the-shelf server fits all the requirements. The closest, Rauthy, lacks pairwise ids.

## Requirements (from the epic)

1. Upstream login with GitHub and Google. Email magic link. Apple later.
2. Standard OIDC to sites: authorization code with PKCE.
3. Per-site subject id: a keyed hash of site and provider identity. We must be able to compute it offline for the one-time rewrite of existing links.
4. One 30-day broker session. No consent screen.
5. "Sign out everywhere": end the broker session and tell each site (OIDC back-channel logout).
6. Register clients by API or config file, so a cartridge key can register a site's live, staged and localhost redirect URIs and store the secret in OpenBao.
7. Postgres storage.
8. Small memory use on a small Nomad node.
9. Open-source license, steady releases, a clean security record.

## Comparison

Legend: yes = confirmed in a primary source. no = confirmed absent or documented as unsupported. ? = not confirmed.

| | Pairwise sub | Back-channel logout | No consent | Upstream GitHub/Google | Email magic link | Client by API/file | Postgres | Memory | License | Releases (as of 2026-11-19) |
|---|---|---|---|---|---|---|---|---|---|---|
| ZITADEL | no (not found) | yes | ? | yes (known; not re-checked) | ? (email OTP exists) | yes (API) | yes | ? | AGPL-3.0 | weekly patches, v4.20.5 on 2026-11-18 |
| Kanidm | no (not found) | no (not found) | yes, per client, not for public clients | no (not found) | no | CLI only (API/file not found) | no, SQLite only | ? | MPL-2.0 | v1.12.1 on 2026-11-13 |
| Rauthy | no (not found) | yes | yes (consent is opt-in, new) | yes | yes | yes (REST API keys) | yes | about 35 MB (their figure, Postgres mode) | Apache-2.0 | v0.37.2 on 2026-10-19; still 0.x |
| authentik | no: `sub` is one id per user | yes | via flow choice | yes | ? | yes (API, blueprints) | yes (required) | 2 GB host advised | MIT, with an enterprise directory under another license | 2026.8.5 on 2026-10-21 |
| Keycloak | yes (mapper) | yes | yes (per client) | yes (known; not re-checked) | no built-in (not confirmed) | yes (admin API) | yes | ? (JVM, heap 50-70% of container) | Apache-2.0 | 26.8.2 on 2026-11-05 |
| Ory Hydra (+ Kratos) | yes | yes | yes (`skip_consent`) | Kratos: yes | Kratos: yes (one-time code) | yes (admin API) | yes | ? | Apache-2.0 | latest v26.2.0 on 2026-03-20 |
| Dex | no (not checked in detail) | ? | ? | yes (connectors) | no | config file | yes | ? | Apache-2.0 | v2.46.1 on 2026-10-21 |
| `node-oidc-provider` + our code | yes (hook we write) | yes (feature flag, default off) | yes (we choose in the interaction) | we write it | we write it | we write it | we write the adapter | small (one Node/Bun process) | MIT | v9.15.0 on 2026-11-13 |

Dex and Logto were looked at only through licenses and release lists. Neither is a close fit and I did not go deeper.

## Sources by claim

- Release lists and licenses: GitHub API, `https://api.github.com/repos/<owner>/<repo>/releases` and `/repos/<owner>/<repo>` for `zitadel/zitadel`, `kanidm/kanidm`, `sebadob/rauthy`, `goauthentik/authentik`, `keycloak/keycloak`, `ory/hydra`, `ory/kratos`, `dexidp/dex`, `panva/node-oidc-provider`.
- ZITADEL license: https://github.com/zitadel/zitadel/blob/main/LICENSE (AGPL-3.0).
- ZITADEL back-channel logout, per application: https://github.com/zitadel/zitadel/blob/main/proto/zitadel/app.proto (`back_channel_logout_uri`). PKCE with S256: https://zitadel.com/docs/apis/openidoauth/endpoints. Pairwise: the OIDC protos (`app.proto`, `application/v2/oidc.proto`) do not mention it. The endpoints page does not mention it either. A user can be created with a chosen id: https://github.com/zitadel/zitadel/blob/main/proto/zitadel/user/v2/user_service.proto (`AddHumanUserRequest.user_id`).
- Kanidm consent and PKCE: https://kanidm.github.io/kanidm/stable/integrations/oauth2.html. SQLite only: https://github.com/kanidm/kanidm/blob/master/book/src/frequently_asked_questions.md ("No, it is not possible swap out the SQLite database"). The word "pairwise" appears only as an enum in `proto/src/oauth2.rs`; I did not confirm that the server issues pairwise ids. I found no back-channel logout and no social login in the book or server source.
- Rauthy: https://github.com/sebadob/rauthy/blob/main/README.md (back-channel logout, "E-Mail + Magic Link + Passkey", upstream providers, Postgres), https://github.com/sebadob/rauthy/blob/main/book/src/intro.md (memory figures: about 57 MB embedded, 35 MB with Postgres, with allocator tuning), https://github.com/sebadob/rauthy/blob/main/book/src/work/api_keys.md (API keys), https://github.com/sebadob/rauthy/blob/main/book/src/config/config.md (`[consent]` section, off unless `consent.enable`; `session_lifetime = 2592000` appears for FedCM sessions only, so the browser session lifetime is not confirmed). New-user request has no id field: `src/api_types/src/users.rs`.
- authentik: sub modes https://github.com/goauthentik/authentik/blob/main/authentik/providers/oauth2/models.py and `id_token.py` (`HASHED_USER_ID` returns `user.uid`, the same value for every client). Back-channel is the default logout method (`OAuth2LogoutMethod`). License split: https://github.com/goauthentik/authentik/blob/main/LICENSE. Sizing: https://docs.goauthentik.io/install-config/install/docker-compose ("at least 2 CPU cores and 2 GB of RAM").
- Keycloak: pairwise mapper validator in https://github.com/keycloak/keycloak/tree/main/services/src/main/java/org/keycloak/protocol/oidc/utils (`PairwiseSubMapperValidator.java`). Heap settings: https://github.com/keycloak/keycloak/blob/main/docs/guides/server/containers.adoc. A fixed memory figure was not retrieved.
- Ory Hydra pairwise: https://github.com/ory/hydra/blob/master/consent/subject_identifier_pairwise.go. The formula is `sha256(sector_identifier || subject || salt)`. Without `sector_identifier_uri`, a client with more than one redirect URI is rejected. Client API: `/admin/clients` in `spec/api.json`. Back-channel field: `backchannel_logout_uri` in the client model.
- Kratos: GitHub and Google providers in https://github.com/ory/kratos/tree/master/selfservice/strategy/oidc (`provider_github.go`, `provider_google.go`); one-time code login https://www.ory.com/docs/kratos/passwordless/one-time-code. Session lifespan is a config key (`session.lifespan`, https://github.com/ory/kratos/blob/master/embedx/config.schema.json).
- `node-oidc-provider`: https://github.com/panva/node-oidc-provider/blob/main/docs/README.md. It documents `pairwiseIdentifier` ("The returned identifier MUST be a non-empty string that is stable for the same account and sector identifier while remaining unlinkable across sectors"), `features.backchannelLogout` (default off), `ttl.Session`, `loadExistingGrant`, and a required production adapter ("Production deployments MUST provide a custom adapter implementation that persists data to external storage"). MIT license: `package.json`. Certified by the OpenID Foundation: README of the repo.

## Candidates

**ZITADEL.** A full identity platform written in Go, with a good API: you can create users with your own id and register applications by API. It supports back-channel logout and PKCE. I found no pairwise subject setting. It is AGPL-3.0, and releases are frequent. It is built for many tenants and many features, so it is heavy for one broker. I did not confirm its memory use, nor a no-consent mode. Fit: weak on the pairwise requirement.

**Kanidm.** A Rust identity server for people and machines, with a strong security focus. Storage is SQLite only, which breaks the Postgres requirement. I found no back-channel logout and no GitHub or Google upstream login. Clients are made by command line. Fit: no.

**Rauthy.** A small Rust server. About 35 MB in Postgres mode by its own figure. It has GitHub and Google upstream login, email magic link with passkeys, back-channel logout, and API keys for scripted client changes. Apache-2.0. It is still 0.x, and the consent screen is only now landing (it is opt-in, so we get none by default). It has no pairwise ids. We cannot set a user id on creation, so we cannot pre-compute the subject for the rewrite. Fit: best off-the-shelf server, but it needs the pairwise decision below.

**authentik.** A mature Python platform with GitHub, Google and Apple sources, back-channel logout, blueprints and an API. Its "hashed user id" mode gives one id per user for all clients, not per site. It needs about 2 GB of RAM by its install page. The repository mixes MIT code with a separately licensed enterprise directory. Fit: too heavy, no pairwise.

**Keycloak.** The standard Java server. It has a pairwise mapper, back-channel logout, per-client consent switch, an admin API and Postgres. It has GitHub and Google brokering. It is JVM-heavy and I found no built-in email magic link. Its pairwise mapper needs a sector identifier, which brings the same multi-host question as Hydra. Fit: works, but it is the heaviest option and has the most surface to patch.

**Ory Hydra with Kratos.** Hydra is the OIDC server; Kratos handles login (GitHub, Google, emailed one-time code). Both are Apache-2.0 and Go. Hydra's pairwise formula is a plain hash we can recompute offline. Hydra has no UI: we still write the login and consent pages, and run two services. Hydra's last tagged release is March 2026, so the cadence is slower than the others (not confirmed whether the Ory team moved releases elsewhere). Fit: strong on requirements, but the most moving parts.

**Dex.** A small Go OIDC connector with GitHub and Google. Its design is a federation proxy and it keeps no user database or session of its own. It does not fit the 30-day session and per-site id needs. Not studied further.

**`node-oidc-provider` plus our own Effect service.** The OIDC engine is a certified, MIT library from a single long-time maintainer, with frequent releases. It gives authorization code, PKCE, back-channel logout, a `pairwiseIdentifier` hook and a `ttl.Session` setting. We write: a Postgres adapter, upstream GitHub and Google login (we already use `arctic`), magic-link email, the consent skip, the admin route that registers clients, and the "sign out everywhere" page. The pairwise hook lets us use a real keyed hash (HMAC) of site and provider identity, and the same function runs in the rewrite script. Fit: best on requirements, at the cost of code we own.

## Recommendation

Build the broker on `node-oidc-provider`.

Why:
- It is the only option where the subject id is our own keyed hash, so the one-time rewrite uses the same function the broker uses. Hydra is the only other option with this, and it needs two services and a sector file.
- The broker is identity only (id, email, name). That is a small surface. The complex parts of OIDC (token rules, PKCE, back-channel logout) come from a certified library.
- The two parts that must be right are narrow: the Postgres adapter and the upstream login callbacks. Both are well-known patterns.

If the operator would rather buy: choose Rauthy, and drop broker-side pairwise. Each site then derives its own per-site id as a keyed hash of the broker `sub`. That keeps sites isolated from each other's databases but lets the broker link a person across sites (it already can). The rewrite then needs the broker user ids, which means importing users through Rauthy before the rewrite.

## Open risks

1. **Library maintainer.** `node-oidc-provider` has one main maintainer. The project is active (releases weekly in 2026-10/11) and certified, but the bus factor is one. Mitigation: it is MIT and the protocol is standard, so a swap to another server means changing the broker, not the sites.
2. **We own a security-critical service.** Sessions, cookies, CSRF on the interaction pages, redirect URI checks and email link replay are ours to get right. Needs a threat review before launch.
3. **Postgres adapter correctness.** The library says `consume` must be atomic. A bug here allows code or token replay. Needs tests against real Postgres.
4. **Pairwise key rotation.** The key behind the per-site id can never change without breaking every site's user links. It belongs in OpenBao with a backup plan.
5. **Sector for staged and localhost.** The epic says a staged copy and localhost use their app's identity. With our own hook, the sector is "app", not "redirect host", so this is free. Hydra and Keycloak would need a `sector_identifier_uri` file listing every redirect URI.
6. **Back-channel logout is off by default** in the library, and it needs each site to store the broker session id (`sid`) against its own session. That work lands in the stompbox OIDC client module.
7. **Not confirmed:** memory use for ZITADEL, Keycloak, Hydra and the library under load; whether ZITADEL has a no-consent mode; Rauthy's browser session lifetime; Kanidm's logout and social login support (absent from the docs I read, not proven absent in the code). Check these before relying on them.
8. **Magic link abuse.** Any email-code flow needs rate limits and a mail sender with good reputation. The broker becomes the single sender for all sites.
9. **Apple later.** Apple sign-in needs a paid developer account and a signed client secret. Nothing in the candidates removes that; authentik ships an Apple source (`authentik/sources/oauth/types/apple.py`); I did not check the others.
