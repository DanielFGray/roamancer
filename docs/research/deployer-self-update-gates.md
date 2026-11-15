# Deployer self-update gates

Research date: 2026-11-15. Research only. Nothing in this file is implemented.

Terms used here:

- A **deployer** is the program that applies desired state. On our host it is the Alchemy runner.
- A **gate** is the check that decides that new deployer code may run.
- A **hash pin** approves code by its exact content hash, such as a git commit id or a Nix store path.
- A **tip commit** is the newest commit on a branch, the one a branch name points to.
- A **Nix store path** is one immutable build output under `/nix/store`, named by a hash of its inputs. A **Nix profile** is a symlink that points to one store path, with numbered older generations kept for rollback.
- **Workload identity** gives each job a short-lived signed identity document (a JWT) that a secret store exchanges for a narrow token. **OIDC** (OpenID Connect) is the standard that GitHub and HCP Terraform use to issue such JWTs.
- In OpenBao policies, the **`sudo` capability** is a permission on a path. It is not the Unix command. Root-protected paths need it.
- **polkit** is the Linux service that decides whether an unprivileged process may ask systemd for a privileged action, such as a unit restart.

Text in quote marks was read from the source file, except where a line says it paraphrases. Other claims paraphrase the cited page. "Not found" means the primary source did not say.

## Bottom line

- Candidate (1), a hash named at `ops login`, has the same shape as the OpenBao plugin catalog. A token with `sudo` records a binary's SHA-256, and OpenBao runs only a binary that matches it. deploy-rs and Cachix Deploy also activate one exact Nix store path.
- Candidate (2), signed commits, is what comin, Flux `GitRepository.spec.verify` and Argo CD source integrity offer. comin always checks only the tip commit. Flux mode `HEAD` and Argo CD mode `head` do the same; only Argo CD mode `strict` checks ancestors. comin documents that an attacker can replay an older signed commit if comin loses its state file.
- Candidate (3), a push as approval, is how Flux bootstrap, Argo CD self-management and unsigned comin work. Write access to the branch is the only gate. Flux runs its own sync as cluster-admin, and comin runs as root.
- Candidate (4), narrow tokens, matches Nomad workload identity, GitHub Actions OIDC, HCP Terraform dynamic credentials and Flux multi-tenancy lockdown. Each run gets a short token bound to claims about who it is. No long-lived broad token sits in the deployer.
- The evidence favors (4) as the base and (1) as the code gate. No surveyed self-updating deployer separates "who can change my code" from "what my credential can do". Each one trusts whoever controls its source, which is the branch, the signing key, or the vendor's update service. The systems that limit damage do it by narrowing the credential. Of the gates, (1) fits our threat best. The human names the code in the same act that supplies the root token, and no standing key exists for an agent to use. (2) adds a key that an agent must not reach. (3) is safe only after (4).
- The switch to new code must be done by a component that the new code cannot change. The plugin catalog works because the fixed OpenBao binary checks the plugin. A runner that checks its own replacement keeps any compromise that reaches it.
- `ops login` already carries the root token through code that agents can edit. The workstation `ops` is in this repository, and `alchemy-runner login` runs over ssh as the operator ([host-owned staged runner](../design/host-owned-staged-runner.md)). No gate on the runner closes that path. This is an inference from our design docs, not prior art.
- OpenBao 2.7.0 adds control groups, a second-person approval on a policy path. The host's NixOS config takes OpenBao from the pinned nixpkgs (`cd4ea8d`) with no override, and that pin ships OpenBao 2.6.4. A config built from this pin does not have control groups. The live host's version was not checked ([nixpkgs package](https://github.com/NixOS/nixpkgs/blob/cd4ea8d57de16f4810bc5f14207bac45fbf19f67/pkgs/by-name/op/openbao/package.nix)).

## Comparison

| System | How it gets new code | Gate | Privilege and credential scope | Rollback |
| --- | --- | --- | --- | --- |
| comin | Polls git, builds the host config, which includes comin, and restarts itself when its unit changes | Optional GPG or SSH signature on the tip commit; refuses a `main` commit behind the last deployed one | root (the unit sets no `User=`) | Not found; earlier generations stay as boot entries |
| Cachix Deploy | Agent waits on a websocket, pulls a store path from the cache, activates it | Activate token, held by whoever runs `cachix deploy activate` | One agent token per agent; agent user not found | Optional `rollbackScript`; a nonzero exit rolls back |
| deploy-rs | Operator pushes a store path over ssh and activates it | ssh as `sshUser`, then sudo to `user` | `sudo -u` by default; root for the system profile | Magic rollback if the tool cannot reconnect within `confirmTimeout` (30 s) |
| colmena | Operator pushes over ssh | ssh access plus `privilegeEscalationCommand` | `targetUser` and the escalation command | Not found |
| Flux CD | Bootstrap commits Flux's own manifests; Flux reconciles them | Git write access; optional PGP or SSH check of HEAD or tag; cosign or notation for OCI | `flux-system` runs as cluster-admin; tenants can be held to impersonated service accounts | None in Kustomization; it retries with backoff |
| Argo CD | A self-managed Application syncs Argo CD's manifests | Git write access; optional AppProject GnuPG check, `head` or `strict` | A project that deploys to the Argo CD namespace has admin access | Manual `argocd app rollback`, refused while auto-sync is on |
| Vault / OpenBao plugins | Operator places a binary in the plugin directory and registers it | SHA-256 recorded by a `sudo` token, or a server config stanza | Plugin runs as a separate process | Not found |
| Nomad workload identity | Credential pattern only | Nomad-signed JWT; role binds audience and claims | One token per task; policies templated by job | Not applicable |
| GitHub Actions OIDC | Credential pattern only | `sub` bound to repo plus branch or environment | Short token (example `ttl` 10 m) | Not applicable |
| HCP Terraform dynamic credentials | Credential pattern only | `sub` bound to org, project, workspace, run phase | Token per run; separate plan and apply roles | Not applicable |
| GitHub self-hosted runner | Downloads a new runner from GitHub when a job arrives | SHA-256 sent by the GitHub service, checked only when present | Host account the runner runs as | Not found |
| HCP Terraform agent | Updates itself to the latest minor version by default | Not found for automatic updates | Non-root user in the official image; agent pool token | Not found |
| TUF | Client fetches signed metadata, then targets | Threshold signatures per role; offline root key | Not applicable | Client refuses metadata older than what it trusts |

## GitOps for NixOS

### comin

comin runs on the host in pull mode. It polls git remotes and deploys the configuration for that machine ([README](https://github.com/nlewo/comin)). comin is part of the NixOS configuration it deploys, so it updates itself. Its module sets `restartIfChanged = false` with the comment "The comin service is restarted by comin itself when it detects the unit file changed." The same unit sets no `User=`, so systemd runs it as root ([module.nix](https://github.com/nlewo/comin/blob/main/nix/module.nix)).

Signature checks are optional. "If `services.comin.gpgPublicKeyPaths != []` or `services.comin.sshAllowedSignersPath` is set, comin only evaluates commits signed by a configured commit-signing trust source. Note only the last commit needs to be signed." ([howtos](https://github.com/nlewo/comin/blob/main/docs/howtos.md#check-git-commit-signatures)). The design refuses force-pushed `main` commits and commits behind the last deployed `main` commit ([design](https://github.com/nlewo/comin/blob/main/docs/design.md)). That protection lives in a state file. If `/var/lib/comin` is deleted, "an attacker could then rollback the repository to a previous signed commit, which could contains CVEs." ([howtos](https://github.com/nlewo/comin/blob/main/docs/howtos.md)).

A `testing-<hostname>` branch runs `switch-to-configuration test`, which does not change the boot entry ([howtos](https://github.com/nlewo/comin/blob/main/docs/howtos.md#how-to-test-a-nixos-configuration-change)). comin can run a `postDeploymentCommand` and can refuse a config whose `machineId` does not match ([module options](https://github.com/nlewo/comin/blob/main/docs/generated-module-options.md)). Failure handling and automatic rollback: not found.

### Cachix Deploy

The agent connects to the Cachix service over websockets and waits. It does no evaluation or build. It pulls binaries from the binary cache and activates them ([overview](https://docs.cachix.org/deploy/)). On NixOS, `services.cachix-agent.enable` starts it, and the agent token goes in `/etc/cachix-agent.token` ([NixOS agent](https://docs.cachix.org/deploy/running-an-agent/nixos)). A deployment starts with `cachix deploy activate` and a separate activate token that the operator generates in the workspace ([deploying](https://docs.cachix.org/deploy/deploying-to-agents/)). The `deploy.json` maps agent names to store paths. An optional `rollbackScript` runs after each deployment, and a nonzero exit rolls the deployment back ([reference](https://docs.cachix.org/deploy/reference)).

The docs do not say which user the agent runs as, how the service checks the activate token, or whether the agent updates itself. The agent is a NixOS option, so a deployed system would carry a new agent version. That is an inference.

### deploy-rs

deploy-rs pushes from the operator's machine. It connects as `sshUser` and deploys the profile as `user`, using `sudo` (default `sudo -u`) when the two differ. `interactiveSudo` allows a password prompt. A profile can target any user. A non-root profile defaults to `per-user/$USER` or `${XDG_STATE_HOME:-$HOME/.local/state}/nix/profiles/$PROFILE_NAME`. Magic rollback is on by default. After activation, deploy-rs must reconnect to the host within `confirmTimeout` (default 30 s), or the host rolls back ([README](https://github.com/serokell/deploy-rs)).

### colmena

colmena pushes over ssh. `deployment.targetUser` sets the ssh login user, and `deployment.privilegeEscalationCommand` raises privileges to activate the profile ([deployment options](https://colmena.cli.rs/unstable/reference/deployment.html)). Rollback: not found.

### Nix profiles owned by a non-root user

A regular user's profiles live in `$XDG_STATE_HOME/nix/profiles`, and each profile link is a garbage-collector root ([Nix manual, profiles](https://github.com/NixOS/nix/blob/master/doc/manual/source/command-ref/files/profiles.md)). `nix-env --rollback` returns a profile to its previous generation ([Nix manual](https://nix.dev/manual/nix/2.28/package-management/profiles.html)). Unprivileged users send builds to the Nix daemon, which runs them under separate build accounts so that one user cannot change another user's builds ([multi-user](https://nix.dev/manual/nix/2.28/installation/multi-user.html)). Users in `allowed-users` (default `*`) may connect to the daemon. The manual warns that adding a user to `trusted-users` is close to giving that user root (paraphrased, [nix.conf](https://nix.dev/manual/nix/2.28/command-ref/conf-file.html)). So the `alchemy` user can build and own its profile without being trusted. This repository's `nixos/` sets neither option, so the NixOS defaults apply. Those defaults were not checked.

### polkit for unit restarts

Since systemd 226, "When systemd requests a polkit decision when managing units it will now add additional fields to the request, including unit name and desired operation." ([systemd NEWS](https://github.com/systemd/systemd/blob/main/NEWS)). A polkit rule can therefore let one system user restart only named units.

## Flux CD and Argo CD

Flux installed by bootstrap upgrades itself. A push of new `gotk-components.yaml` to the bootstrap path makes Flux apply it, or `flux bootstrap` writes and pushes it ([upgrade](https://fluxcd.io/flux/installation/upgrade/)). By default the controllers run under a service account with `cluster-admin`. The multi-tenancy lockdown adds `--no-cross-namespace-refs`, `--no-remote-bases` and `--default-service-account`, so tenant objects run as impersonated service accounts. The platform's own `flux-system` still reconciles as cluster-admin ([multi-tenancy](https://fluxcd.io/flux/installation/configuration/multitenancy/)).

`GitRepository.spec.verify` checks PGP (`.asc` keys) or SSH (`.sshpub` keys) signatures. The modes are `HEAD`, `Tag` and `TagAndHEAD`. On a failed check the source is not ready and Flux retries with backoff ([GitRepository](https://fluxcd.io/flux/components/source/gitrepositories/)). `OCIRepository.spec.verify` supports cosign (keys or keyless with OIDC issuer and subject matchers) and notation ([OCIRepository](https://fluxcd.io/flux/components/source/ocirepositories/)). A Kustomization does not roll back. It sets `Ready` to false and retries ([Kustomization](https://fluxcd.io/flux/components/kustomize/kustomizations/)).

Argo CD can manage itself because all its settings are Kubernetes manifests. Projects that can deploy to the Argo CD namespace grant admin access ([declarative setup](https://argo-cd.readthedocs.io/en/stable/operator-manual/declarative-setup/)). The old `signatureKeys` GnuPG check is deprecated ([gpg verification](https://argo-cd.readthedocs.io/en/stable/user-guide/gpg-verification/)). Since 3.5, `spec.sourceIntegrity.git.policies` replaces it. Mode `head` checks the target revision. Mode `strict` checks the target and its ancestors back to the latest "seal" commit, a signed commit with an `Argocd-gpg-seal` trailer. A revision that fails is not synced ([source integrity](https://argo-cd.readthedocs.io/en/stable/user-guide/source-integrity-git-gpg/)). Argo CD refuses a rollback of an application that has automated sync on ([auto sync](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)).

## Vault and OpenBao plugin catalog

In Vault, the catalog lives behind the barrier. Registration checks that the binary is in the configured plugin directory and matches the given SHA-256. External plugins run as separate processes ([Vault plugin architecture](https://developer.hashicorp.com/vault/docs/plugins/plugin-architecture)). OpenBao's register endpoint requires the `sha256` parameter and the `sudo` capability ([OpenBao catalog API](https://github.com/openbao/openbao/blob/main/website/content/docs/api/system/plugins-catalog.mdx)). `sys/plugins/catalog/:type/:name` is a root-protected path ([OpenBao policies](https://github.com/openbao/openbao/blob/main/website/content/docs/concepts/policies.mdx)). OpenBao 2.7.0 restricts catalog writes to the root namespace (GHSA-cg72-x35g-xfp8) ([changelog](https://github.com/openbao/openbao/blob/main/CHANGELOG.md)).

OpenBao differs from Vault. Version 2.5.0 added "declarative plugin distribution via OCI images" through a `plugin` config stanza, with `plugin_auto_download` and `plugin_auto_register` ([changelog](https://github.com/openbao/openbao/blob/main/CHANGELOG.md)). In that mode the server config, not a token, approves the plugin. `sha256sum` is the digest of the plugin binary, not of the OCI image. `plugin_auto_download` defaults to false, and `plugin_download_behavior = "fail"` stops startup on a failed download ([plugin config](https://openbao.org/docs/configuration/plugins/)). OpenBao 2.7.0 allows a manifest digest pin instead of `sha256sum`, drops `sha256sum` for manually installed binaries, and makes `plugin_auto_register` default to true ([changelog](https://github.com/openbao/openbao/blob/main/CHANGELOG.md)). An OpenBao blog post says the hash is always required. The later changelog supersedes it ([blog](https://openbao.org/blog/features-declarative-plugins/)). Rollback: not found.

## Narrow tokens through workload identity

Nomad clients use each task's workload identity to get that task's own token through a JWT auth method that reads Nomad's JWKS URL. The role sets `bound_audiences` and `claim_mappings`, and policies can template paths from `nomad_namespace` and `nomad_job_id` ([Nomad Vault ACL](https://developer.hashicorp.com/nomad/docs/integrations/vault/acl)). Nomad 1.10.0 removed the older token-based flow for allocations ([Nomad changelog](https://github.com/hashicorp/nomad/blob/main/CHANGELOG.md)).

GitHub's guide binds a Vault JWT role with `bound_claims` (for example, `repository`) and a short `ttl` (example `10m`) ([GitHub OIDC with Vault](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-hashicorp-vault)). The `sub` claim can be `repo:ORG/REPO:ref:refs/heads/BRANCH` or `repo:ORG/REPO:environment:NAME`, and `job_workflow_ref` names a reusable workflow ([OIDC reference](https://docs.github.com/en/actions/reference/security/oidc)).

HCP Terraform binds `sub` to `organization:...:project:...:workspace:...:run_phase:...`. It can use separate roles for plan and apply, and the token lives only for that phase ([dynamic credentials](https://developer.hashicorp.com/terraform/cloud-docs/dynamic-provider-credentials/vault-configuration)).

These patterns avoid a long-lived broad token because the issuer signs a short claim set per run. The secret store's role decides which policies each claim set gets.

### Stopping escalation in OpenBao

This list is not complete. Policy assignment through identity groups and entities was not checked.

- Policies are deny by default, and `deny` always wins ([policies](https://github.com/openbao/openbao/blob/main/website/content/docs/concepts/policies.mdx)). A token that may write a policy it holds can grant itself anything. The docs update policies through `sys/policy/<name>`, so a narrow policy must not grant `sys/policy/*` or `sys/policies/acl/*`.
- A new child token's policies must be a "subset of the policies belonging to the token making the request, unless the calling token is root or contains `sudo` capabilities to `auth/token/create`." ([token API](https://github.com/openbao/openbao/blob/main/website/content/docs/api/auth/token.mdx)).
- A token role's `allowed_policies` replaces that subset rule: tokens "can be created with any subset of the policies in this list, rather than the normal semantics of tokens being a subset of the calling token's policies" (same page). A token that may write `auth/token/roles/*` can therefore issue any policy it lists.
- The JWT role API documents no subset check on `token_policies` ([JWT API](https://github.com/openbao/openbao/blob/main/website/content/docs/api/auth/jwt.mdx)). A token that may write `auth/<mount>/role/*` can therefore bind any claims to any policy. A policy can restrict `token_policies` on that path with `allowed_parameters`. That restriction was not tested here.
- Mounting auth methods, writing the plugin catalog and creating orphan tokens are root-protected and need `sudo` ([policies](https://github.com/openbao/openbao/blob/main/website/content/docs/concepts/policies.mdx)).
- Root tokens have the `root` policy, and "A root user can do _anything_ within OpenBao." ([policies](https://github.com/openbao/openbao/blob/main/website/content/docs/concepts/policies.mdx), [tokens](https://github.com/openbao/openbao/blob/main/website/content/docs/concepts/tokens.mdx)). No policy, role or control group limits a token with the `root` policy.

### Multi-person approval

Vault's control groups need a Vault Enterprise license or HCP Vault Dedicated ([Vault control groups](https://developer.hashicorp.com/vault/docs/enterprise/control-groups)). OpenBao 2.7.0 adds them: "a new ACL policy stanza, `control_group`, which specifies when a second party must approve a request for a path." ([changelog](https://github.com/openbao/openbao/blob/main/CHANGELOG.md)). A gated request returns a wrapped token. Members of a named identity group approve it with `sys/control-group/authorize`, and the unwrap runs the stored request. `self_authorization` defaults to false. `controlled_capabilities` limits which operations need approval. "OpenBao does not send any notification to the approvers to tell them that they have a pending request." ([control groups](https://github.com/openbao/openbao/blob/main/website/content/docs/concepts/control-groups.mdx)). Whether root tokens skip control groups is not stated. The root policy text above implies they do.

## Self-updating runners

A GitHub self-hosted runner updates itself when GitHub assigns it a job. `--disableupdate` turns this off, but GitHub stops assigning jobs to a runner more than 63 days behind ([self-hosted runners](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)). The updater gets the package URL and hash from the service. `ValidateRunnerHash` compares SHA-256 only "if it is provided" ([SelfUpdater.cs](https://github.com/actions/runner/blob/main/src/Runner.Listener/SelfUpdater.cs)). Trust rests on the GitHub service and TLS. A signature check: not found.

An HCP Terraform agent updates itself to the latest minor version by default. `-auto-update` takes `minor`, `patch` or `disabled`. The official image runs as the non-root `tfc-agent` user. The docs tell you to check the checksum and the signature of `SHA256SUMS` for a manual download. For automatic updates, verification is not found ([agents](https://developer.hashicorp.com/terraform/cloud-docs/agents/agents)).

## Other patterns

The Update Framework (TUF) splits trust across four roles: root, targets, snapshot and timestamp. Each role needs a threshold of signatures. The specification says root keys must be kept offline, and that a client must not replace a metadata file with one of a lower version number ([TUF specification](https://theupdateframework.github.io/specification/latest/)). This rule is the defense that comin's state file gives only while the file survives.

Kyverno `verifyImages` checks image signatures and attestations at admission. `mutateDigest` rewrites tags to digests, and `attestors.count` sets how many signers must pass ([Kyverno verifyImages](https://release-1-18-0.kyverno.io/docs/policy-types/cluster-policy/verify-images/overview/)). It is a gate outside the deployer that the deployer cannot change.

## Fit for our host

The threat is an agent that runs as the operator's account and holds the operator's ssh key. It has neither the sudo password nor the root token. Points marked "inference" have no source that states them.

### (1) The login names a commit hash

- The OpenBao plugin catalog is the prior art. There a privileged token records the hash and the fixed server checks it. Cachix Deploy and deploy-rs also activate one exact store path.
- The checker must be code that the update cannot replace. In the catalog, OpenBao checks the plugin. If the runner's current code builds and checks its own successor, a bad commit that once goes live receives every later token and can refuse or fake later switches. comin and the GitHub runner have this property (inference). A small switcher built by `ops rebuild`, and changed only by it, removes it.
- The human reads the hash through tools in the shared account. The workstation `ops` is in this repository, so an agent can change what it shows or sends (inference). The runner side, from the Nix store, should print the commit it will build and its subject at the prompt. The human then compares that with a source the agent cannot write.
- Building a named commit as `alchemy` needs no Nix trust setting. Builds run in the daemon's sandbox under build users. `alchemy` must not be in `trusted-users`, which is root-equivalent. The profile belongs in `alchemy`'s state directory. A polkit rule can limit restarts to the runner's units, or the switcher can start the runner itself.
- For rollback, keep the previous profile generation (`nix-env --rollback`). deploy-rs shows the shape. It switches, waits for a confirmation, and reverts when none arrives before the timeout.

### (2) Commits signed by a hardware key

- comin, Flux `.spec.verify` and Argo CD source integrity are the prior art.
- comin and Flux accept SSH signatures. If the signing key is the ssh key that agents hold, an agent can sign (inference). The key must be separate and must need a human action per signature. This research did not check hardware-key touch policies.
- comin, Flux `HEAD` and Argo CD `head` check only the tip. One signature approves every agent-written ancestor. Only Argo CD's `strict` mode with seal commits checks ancestors.
- Replay of an older signed commit is a documented comin risk. The gate needs a record of the last approved commit that only grows, as in TUF's version rule.
- The trusted key list must come from the NixOS config that only `ops rebuild` changes. A key list in the deployed tree lets a signed commit add a new key (inference).

### (3) A push to a branch is the approval

- Flux bootstrap, Argo CD self-management and comin without signatures are the prior art. Each one gives branch writers the deployer's full privilege, which is cluster-admin for Flux and root for comin.
- Agents can push, so this gate is open to them. After (4), a push-approved runner holds the narrow token and nothing more. The runner still sees every app's secret references and can deploy any app.

### (4) Narrow the token

- Nomad workload identity, GitHub OIDC, HCP Terraform's separate plan and apply roles, and Flux tenants that run as impersonated service accounts are the prior art. The broad power stays with a rare, human-held step.
- Nomad workload identity covers Nomad tasks. The runner is a systemd service, so it needs its own narrow token, minted at login from a token role with `allowed_policies` (inference).
- The narrow policy must not grant `sys/policy/*`, `sys/policies/acl/*`, `auth/token/roles/*`, any `sudo` capability, or writes to `auth/<mount>/role/*` unless `allowed_parameters` fixes `token_policies`. Each of these paths lets a token grant itself more. The list is not complete (see "Stopping escalation in OpenBao").
- Rare platform and policy work then needs the root token or a control-group approval. Control groups need OpenBao 2.7.0, an identity group of approvers, and `self_authorization = false`. Approvers must authenticate with something agents do not hold. The host runs 2.6.4 today.
- Even a narrow token can deploy any app and set any app secret. That limit is the residual power that a push or a bad runner build can use.
