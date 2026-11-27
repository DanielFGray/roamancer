# roamancer

## Decisions

- Secrets stay in OpenBao: narrow per-purpose tokens, `secret/data/<project>` isolation, rotation. Alchemy owns application desired state on the rebuilt NixOS host.
- The production host is rebuilt from a backup on a fresh NixOS install, with nixpkgs pinned through `flake.lock`. Platform services start in the new service model on that host, so plans need no in-place migration of running services.
- Alchemy owns application lifecycle on the rebuilt NixOS host. Nix owns the host and rootless Podman setup. Nomad schedules application containers. Application properties contain secret references, not secret values.

## Platform changes

- New `tools/alchemy` code reaches the control host through `ops switch <commit>`, which needs the OpenBao login token. A change to `nixos/`, `flake.nix`, `flake.lock` or `tools/alchemy/src/gate/` needs `ops rebuild`, which needs the operator's password. After a change to tools/alchemy merges into develop, ask the operator for `ops switch <commit>` straight away, so workstation ops and the runner stay level. Ask for `ops rebuild` only when a deploy needs it. A branch that adds an operation or a payload key can merge at any time: until the switch, `ops` stops each call that needs the newer runner with "run ops switch". A commit that adds a key to a cartridge still makes the older runner refuse that cartridge, so keep it on a branch and merge it into develop just before the switch or rebuild.
- The runner reads platform cartridges from `tools/alchemy/platform/` and from `platform/` in the site folder (the git repository that OPS_SITE names), and `placement.json` from the site folder. An edit there reaches the runner when it is committed in the site folder and `ops switch` runs. A platform cartridge that names this installation, such as its DNS records, goes in the site folder.
- Stored job rows decode when they run. Removing a job operation needs no migration: older rows stay listed, and recovery skips them. A key added to a job payload needs a default, so a row stored before the change still runs.
- A privileged action is one operation in `tools/alchemy/src/operations.ts`; see docs/design/control-plane-operations.md.
- Retiring an app: `ops retire run <app>`, then remove the lines `ops retire check <app>` lists; see docs/design/app-retirement.md.
