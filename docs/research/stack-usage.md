# Stack usage: tavern, barkeep, foreman, roamancer, knowledgebase

Window: **2026-08-27 to 2026-11-25** (90 days). Every number below is measured; each sits next to the command that produced it. Anything not measurable is marked `unknown` with a reason. No estimates. Facts only, no judgement or recommendation.

Two stores feed every number:

- **sessions** — agent sessions on this machine across Claude Code, Codex, opencode (the `sessions` skill).
- **task store** — `~/.tasks/tasks.db` (SQLite): `items` (tasks/epics), `labels`/`item_labels`, `logs`, `runs` (foreman's run ledger).

Sessions are scoped to a project's build directory at a path boundary, so a sibling worktree (e.g. `roamancer-live`) is not folded in.

Definitions used throughout:

- **active days** — distinct calendar days in the window with ≥1 session `updated`.
- **active hours** — distinct clock-hours (`YYYY-MM-DD HH`) in the window with ≥1 session `updated`. This is a wall-clock activity measure, **not** cumulative person-hours. Cumulative busy-time across CLIs is `unknown`: only opencode stores per-session start/end timestamps, and only foreman stores a sparse `active_minutes` per run; Claude, Codex and Cursor record neither.

---

## 1. Sessions

One query over the sessions corpus, windowed and bucketed by build-directory path boundary:

```bash
bun ~/.agents/skills/sessions/scripts/sessions.ts --sql "
with scoped as (
  select *,
    case
      when cwd = '/home/dan/build/tavern'        or cwd like '/home/dan/build/tavern/%'        then 'tavern'
      when cwd = '/home/dan/build/barkeep'       or cwd like '/home/dan/build/barkeep/%'       then 'barkeep'
      when cwd = '/home/dan/build/foreman'       or cwd like '/home/dan/build/foreman/%'       then 'foreman'
      when cwd = '/home/dan/build/roamancer'     or cwd like '/home/dan/build/roamancer/%'     then 'roamancer'
      when cwd = '/home/dan/build/knowledgebase' or cwd like '/home/dan/build/knowledgebase/%' then 'knowledgebase'
      when cwd = '/home/dan/build/quill'         or cwd like '/home/dan/build/quill/%'         then 'quill'
      when cwd = '/home/dan/build/amux'          or cwd like '/home/dan/build/amux/%'          then 'amux'
      when cwd = '/home/dan/build/pg-sourcerer'  or cwd like '/home/dan/build/pg-sourcerer/%'  then 'pg-sourcerer'
      when cwd = '/home/dan/build/dfg.rocks'     or cwd like '/home/dan/build/dfg.rocks/%'     then 'dfg.rocks'
      when cwd = '/home/dan/build/setlist'       or cwd like '/home/dan/build/setlist/%'       then 'setlist'
    end as project
  from all_sessions
  where updated >= '2026-08-27' and updated <= '2026-11-25 23:59:59'
)
select project, count(*) as sessions,
  count(distinct date_trunc('day', updated))  as active_days,
  count(distinct date_trunc('hour', updated)) as active_hours,
  count(*) filter (where source='claude')   as claude,
  count(*) filter (where source='codex')    as codex,
  count(*) filter (where source='opencode') as opencode
from scoped where project is not null group by 1 order by sessions desc"
```

### The five projects

| project | sessions | active days | active hours | claude | codex | opencode |
|---|---:|---:|---:|---:|---:|---:|
| roamancer | 176 | 17 | 41 | 81 | 58 | 37 |
| tavern | 146 | 5 | 11 | 128 | 13 | 5 |
| foreman | 65 | 16 | 28 | 54 | 2 | 9 |
| knowledgebase | 16 | 6 | 10 | 15 | 0 | 1 |
| barkeep | 5 | 1 | 3 | 5 | 0 | 0 |

### Top 5 other projects (same query, for scale)

Selected by all-time corpus session count (excluding the five target projects, the `~/build` parent, and the tools' state dirs): quill, amux, pg-sourcerer, dfg.rocks, setlist. Values below are windowed.

| project | sessions | active hours |
|---|---:|---:|
| quill | 527 | 220 |
| amux | 253 | 93 |
| pg-sourcerer | 121 | 48 |
| setlist | 68 | 45 |
| dfg.rocks | 53 | 28 |

### Sessions per week (the five projects)

Same corpus, grouped by week (`date_trunc('week', updated)`), windowed:

```bash
bun ~/.agents/skills/sessions/scripts/sessions.ts --sql "
select <project case>, date_trunc('week', updated) as week, count(*) as sessions
from all_sessions
where updated >= '2026-08-27' and <cwd boundary filter over the five dirs>
group by 1, 2 order by 2, 1"
```

| week (Mon) | tavern | barkeep | foreman | roamancer | knowledgebase |
|---|---:|---:|---:|---:|---:|
| 2026-08-31 | 0 | 0 | 1 | 0 | 0 |
| 2026-09-07 | 0 | 0 | 1 | 0 | 0 |
| 2026-09-28 | 0 | 0 | 1 | 0 | 0 |
| 2026-10-05 | 0 | 0 | 1 | 2 | 0 |
| 2026-10-12 | 0 | 0 | 1 | 1 | 0 |
| 2026-10-19 | 0 | 0 | 0 | 22 | 0 |
| 2026-10-26 | 0 | 0 | 16 | 9 | 12 |
| 2026-11-02 | 0 | 0 | 24 | 0 | 0 |
| 2026-11-09 | 0 | 0 | 4 | 1 | 1 |
| 2026-11-16 | 5 | 5 | 15 | 129 | 3 |
| 2026-11-23 | 141 | 0 | 1 | 12 | 0 |

Tavern and roamancer are concentrated bursts (tavern: 141 of its 146 sessions in one week; roamancer: 129 in the week of 2026-11-16). Foreman is steady across the window. Knowledgebase and barkeep are light.

### Sessions the two tools run themselves, separate from the operator's build dir

Foreman and barkeep also run their own agent sessions under their state directories. These are the tools' operation, not the operator driving a session in the project:

```bash
bun ~/.agents/skills/sessions/scripts/sessions.ts --sql "
select
  case
    when cwd like '/home/dan/.local/state/foreman%' or cwd like '/home/dan/.local/share/foreman%' then 'foreman-state-dirs'
    when cwd like '/home/dan/.local/state/barkeep%' or cwd like '/home/dan/.barkeep%' then 'barkeep-state-dirs'
  end as bucket, count(*) as sessions
from all_sessions where updated >= '2026-08-27' group by 1"
```

| bucket | sessions |
|---|---:|
| foreman-state-dirs | 352 |
| barkeep-state-dirs | 29 |

---

## 2. Real jobs

First human message of sessions across the five projects, read with `--history --all --sql` (one run per project). The `kind='human'` label is a keyword heuristic, so coordinator dispatches can read as human; the jobs below are the ones in the operator's own voice.

Command form used to extract first asks (per project):

```bash
bun ~/.agents/skills/sessions/scripts/sessions.ts --project /home/dan/build/<proj> --days 90 --history --all --sql "
select s.id, date(s.updated), s.source, left(m.text,160)
from sessions s join messages m on m.session_id = s.id and m.kind='human'
where m.seq = (select min(m2.seq) from messages m2 where m2.session_id = s.id and m2.kind='human')
order by s.updated desc"
```

Evidence for "human stepped in by hand" comes from mid-session human messages in the same histories (`--history --all --sql`, `kind='human'`, filtered for manual-step language). "No" means no such mid-session message was found in that session.

| # | date | project | job (user's words, quoted) | projects touched | human by hand |
|---|---|---|---|---|---|
| 1 | 11-25 | roamancer | "we just renamed this project from server-ansible…" | roamancer | yes — "i ran it, it worked, i logged in with the n…", "i think i did it all" (OpenBao setup by hand) |
| 2 | 11-22 | roamancer | "what is kubernetes and how does it compare…" | roamancer | no |
| 3 | 11-20 | roamancer | "theres someone who keeps posting a contact…" | roamancer (dfg.rocks/setlist sites) | no |
| 4 | 11-18 | roamancer | "i want to make sure our current alchemy+nom…" (Postgres branching) | roamancer | yes — "i set a password for dan on cynic", "commit. i just finished unseal migrate…" |
| 5 | 11-18 | roamancer | "how can we make it easier to deploy without…" (sudo-free deploy) | roamancer | yes — "i just ran rebuild", "i think i did it? can you run the plan" |
| 6 | 11-18 | roamancer | "i really want some kind of dashboard…" (ops dashboard) | roamancer | yes — "i set min memory to 4gb" |
| 7 | 11-18 | roamancer | "i have a 'twitter-bookmarks' app that ive a…" (shutdown) | roamancer + twitter-bookmarks + knowledgebase | no |
| 8 | 11-25 | tavern | "can we figure out why phoenix still require…" (stale JS after deploy) | tavern + roamancer (deploy) | yes — "release it", "small nit before we release" |
| 9 | 11-23 | tavern | "i think i changed my mind, user polls an…" | tavern | yes — "i created a role botender to give to users…" |
| 10 | 11-25 | foreman | "idk if its a foreman change or a skill update…" | foreman | no |
| 11 | 11-17 | foreman | "okay weve been trying a few different ways…" (herdr layout) | foreman + herdr | yes — "oh.. i just remembered the other reason i m…" |
| 12 | 11-13 | foreman | "where did we get with moving foreman ui out…" | foreman + herdr | no |
| 13 | 11-10 | foreman | "so i think the theme in this project is…" (Factorio-style pipelines) | foreman | no |
| 14 | 11-03 | foreman | "ive been thinking about making an editor…" (built-in editor) | foreman + herdr | no |
| 15 | 10-29 | foreman | "i want to migrate this app from effect v3 t…" | foreman | no |
| 16 | 10-28 | foreman | "can you make `bun start quota` work again…" | foreman | yes — ran the command and reported it broken |
| 17 | 09-07 | foreman | "can you make the quota cli command show how…" | foreman | no |
| 18 | 11-17 | knowledgebase | "i think i want to merge ../twitter-bookmark…" | knowledgebase + twitter-bookmarks | no |
| 19 | 10-29 | knowledgebase | "can you help migrate this app to use effect…" | knowledgebase | no |

**Barkeep note:** all 5 barkeep sessions in the window are coordinator dispatches ("Your task is in the task store: run `tasks show …`"). No session in barkeep's build dir has a message in the operator's own voice — barkeep is worked on entirely through delegation in this window. Its own agents run under `~/.local/state/barkeep-prod/` (29 sessions above).

Pattern in the evidence: "human by hand = yes" concentrates in roamancer (deploy/OpenBao/ssh steps) and, once each, around tavern releases and foreman quota. Knowledgebase and most foreman sessions show the operator steering by asking, with the agent doing the work.

---

## 3. Foreman runs

Landed = `outcome = 'committed'`; dropped = `'dropped'`; handed-off = `'handed-off'`; `answered` is the research-outcome value (shown for context); `open` = `outcome is null`.

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select project, count(*) as runs,
  sum(case when outcome='committed' then 1 else 0 end) as landed,
  sum(case when outcome='dropped' then 1 else 0 end) as dropped,
  sum(case when outcome='handed-off' then 1 else 0 end) as handed_off,
  sum(case when outcome='answered' then 1 else 0 end) as answered,
  sum(case when outcome is null then 1 else 0 end) as open
from runs
where project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
  and started_at >= '2026-08-27'
group by project order by runs desc"
```

| project | runs | landed | dropped | handed-off | answered | open |
|---|---:|---:|---:|---:|---:|---:|
| foreman | 183 | 35 | 0 | 148 | 0 | 0 |
| roamancer | 39 | 24 | 0 | 14 | 0 | 1 |
| tavern | 3 | 3 | 0 | 0 | 0 | 0 |
| barkeep | 1 | 0 | 0 | 1 | 0 | 0 |
| knowledgebase | 0 | 0 | 0 | 0 | 0 | 0 |

Knowledgebase has **no runs in the window** — foreman has not scheduled it.

By work type (same filter):

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select project, work, count(*) as n,
  sum(case when outcome='committed' then 1 else 0 end) as landed
from runs where project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
  and started_at >= '2026-08-27'
group by project, work order by project, n desc"
```

| project | work | runs | landed |
|---|---|---:|---:|
| foreman | review | 97 | 0 |
| foreman | build | 85 | 34 |
| foreman | correction | 1 | 1 |
| roamancer | build | 29 | 21 |
| roamancer | review | 7 | 0 |
| roamancer | research | 3 | 3 |
| tavern | build | 3 | 3 |
| barkeep | build | 1 | 0 |

Foreman's own 148 handed-off runs are dominated by 97 review runs — foreman reviews itself heavily but lands only 35 builds.

---

## 4. Backlogs

Task counts by status (`items`, filtered to the five projects):

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select project,
  sum(case when status='open' then 1 else 0 end)        as open,
  sum(case when status='in_progress' then 1 else 0 end) as in_progress,
  sum(case when status='proposed' then 1 else 0 end)    as proposed,
  sum(case when status='draft' then 1 else 0 end)       as draft,
  sum(case when status='done' then 1 else 0 end)        as done,
  sum(case when status='canceled' then 1 else 0 end)    as canceled
from items where project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
group by project order by 2 desc"
```

| project | open | in_progress | proposed | draft | done | canceled |
|---|---:|---:|---:|---:|---:|---:|
| roamancer | 192 | 7 | 54 | 10 | 297 | 69 |
| foreman | 182 | 0 | 53 | 35 | 351 | 85 |
| tavern | 111 | 5 | 26 | 7 | 177 | 15 |
| knowledgebase | 52 | 0 | 2 | 8 | 183 | 13 |
| barkeep | 19 | 1 | 0 | 0 | 4 | 0 |

Open bugs (label `bug`, status `open`):

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select i.project, count(*) from items i
join item_labels il on il.item_id=i.id join labels l on l.id=il.label_id
where l.name='bug' and i.status='open'
  and i.project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
group by i.project"
```

| project | open bugs |
|---|---:|
| foreman | 30 |
| roamancer | 25 |
| tavern | 11 |
| knowledgebase | 6 |
| barkeep | 1 |

Open questions (label `question`, status `open`):

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select i.project, count(*) from items i
join item_labels il on il.item_id=i.id join labels l on l.id=il.label_id
where l.name='question' and i.status='open'
  and i.project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
group by i.project"
```

| project | open questions |
|---|---:|
| roamancer | 13 |
| foreman | 6 |
| tavern | 3 |
| knowledgebase | 2 |
| barkeep | 1 |

Open epics (`type='epic'`, status `open`), with titles:

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select project, count(*) from items
where type='epic' and status='open'
  and project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
group by project order by 2 desc"
```

| project | open epics |
|---|---:|
| roamancer | 28 |
| tavern | 18 |
| foreman | 18 |
| knowledgebase | 7 |
| barkeep | 3 |

Titles (same filter, full list):

**barkeep** — Close the bot loop: Tavern thread to staged fix, with foreman doing the work · botender runs saved code: slash commands, npm packages, storage and event hooks (nibblrjr ideas) · [sandbox] Agents work freely inside their project; writes, escapes and domains outside it ask in Tavern.

**foreman** — EPIC: foreman — autonomous task dispatcher for the agent fleet · EPIC: a vanished worker's worktree is evidence — settle it instead of asking the operator · EPIC: The audit — a periodic conversation about the code, in the operator's own checkout · EPIC: Fleet metrics — what the escalation ladder is actually buying · EPIC: foreman race — N rungs on one prompt, converging by synthesis · EPIC: Every lifecycle step is a foreman command · Foreman as the one source for model state: catalog, ladder, quota and the skill · EPIC: Human-in-the-loop foreman on hc and herdr-app · Working with an agent's checkout is one click: open, preview, or no worktree at all · The dispatcher reacts to changes instead of polling · The operator designs the agent contract: agent blocks have named exits, and prompts are the operator's text · Pipeline blocks are defined by one interface that built-in and operator-written kinds share · Desktop pipeline editor as a herdr-app mod · Workflows a project can choose: where agents work, GitHub issues and PRs, workers and council · Command blocks and plugin kinds: blocks that run commands to change the work, choose a route, talk to the outside, and gate with task context · Software as a factory: ideas go in as tasks and come out deployed · One needs-you list for every project and every hc agent · Manage model tiers and reviewers from the web UI by drag and drop.

**knowledgebase** — Zettelkasten knowledge workspace pivot · Replace note UUIDs with pg_hashids on PostgreSQL 18 · EPIC: TypeScript rewrite — Effect-TS backend + Solid.js SPA · EPIC: Adopt solid-query + Kobalte in SPA · EPIC: Offline-first knowledgebase (PGlite + TanStack DB) · EPIC: Derive tags and links as generated columns on notes · EPIC: Sources — saved X/Reddit/web posts from twitter-bookmarks.

**roamancer** — EPIC: Server deployment infrastructure · EPIC: Infra server-side agent (HTTP control plane) · EPIC: Unify CLI and server deploy paths · WAYFINDER: Movable stateful services (placement, discovery, backups) spec · EPIC: Migrate movable-stateful-services stack to real rootless podman · Harden the server-ansible control plane for production · Off-host, restorable backups · Infra owns the whole service lifecycle after bootstrap · Migrate server-ansible from Ansible/Debian to declarative NixOS · Bring cynic into the NixOS, Nomad, and Alchemy production model · Stand up setlist (GigList) on cynic (fresh instance, no data move) · Apps declare Postgres and Valkey needs; the platform provisions and connects them · Replace Caddy with Traefik as cynic's ingress · Move every service on atheist to cynic under Alchemy · Run cynic and atheist as one Nomad cluster · Staged releases with a copied database · Cartridges live in app repos; server-ansible keeps only the platform · Fleet web UI: manage the fleet from the browser, beyond CLI parity · Host program: ops makes one ssh call or one git push per operation · [feature] Local dev Postgres: ops dev db on one shared cluster · Observability: better dashboards, alerts to ntfy, agent investigations with OK-gated actions · Retire an app: ops retire command and runbook · Shared login: one broker for GitHub, Google and email sign-in across the sites · Simplify roamancer: keep, replace or delete each part · Control plane as a deep module: one definition per operation · Forgejo is the release remote · User feedback form in setlist, dfg.rocks and postgres.garden, surfaced as OTLP logs · Each tailnet route gets its own Tailscale Service name.

**tavern** — EPIC: Realtime chat experience · EPIC: Rich messaging experience · EPIC: Permissions and server administration · EPIC: Member experience and notifications · EPIC: Moderation and trust safety · EPIC: Voice, DMs, and integrations · EPIC: Reliability and production readiness · EPIC: Bot platform · barkeep eval: run code snippets from Tavern messages · EPIC: Email verification, the Unverified role and role-level deny · Refactor pass: finish the Scope migration and remove duplicated paths · Public launch at tavern.danielfgray.com · EPIC: Voice channels with camera and screen share · EPIC: Profile cards (hover card, bio, avatars) · EPIC: Split server settings into top-level settings · [questions] Polls and bot prompts as kinds of one Question · Voice room layouts: grid, spotlight, sidebar, fullscreen and the sharer's tile mode · EPIC: Shared core for self-hosted adoption.

---

## 5. Hand repairs

Task-log entries in the window whose text matches any of `"by hand"`, `"manual"`, `"hand repair"`, `"workaround"`:

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select i.project, count(*) from logs l join items i on i.id = l.item_id
where i.project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
  and l.created_at >= '2026-08-27'
  and (l.message like '%by hand%' or l.message like '%manual%'
       or l.message like '%hand repair%' or l.message like '%workaround%')
group by i.project"
```

| project | matching entries |
|---|---:|
| roamancer | 48 |
| foreman | 28 |
| tavern | 11 |
| knowledgebase | 5 |
| barkeep | 1 |

Per-term breakdown (same filter; one message may match several terms, so columns overlap and do not sum to the total):

```bash
sqlite3 -readonly ~/.tasks/tasks.db "
select i.project,
  sum(case when l.message like '%by hand%'      then 1 else 0 end) as by_hand,
  sum(case when l.message like '%manual%'       then 1 else 0 end) as manual,
  sum(case when l.message like '%hand repair%'  then 1 else 0 end) as hand_repair,
  sum(case when l.message like '%workaround%'   then 1 else 0 end) as workaround
from logs l join items i on i.id = l.item_id
where i.project in ('tavern','barkeep','foreman','roamancer','knowledgebase')
  and l.created_at >= '2026-08-27' group by i.project"
```

| project | by_hand | manual | hand_repair | workaround |
|---|---:|---:|---:|---:|
| foreman | 22 | 4 | 1 | 1 |
| roamancer | 17 | 27 | 0 | 7 |
| tavern | 6 | 2 | 0 | 4 |
| barkeep | 1 | 0 | 0 | 0 |
| knowledgebase | 1 | 3 | 0 | 1 |

Caution: `"manual"` and `"workaround"` over-count real hand repairs — they also match agent reports that say a workaround was *removed* or that something runs "manually" in prose. `"by hand"` is the tightest signal.

Up to 10 examples (task id + one line):

| task | project | line |
|---|---|---|
| ts-93854c | foreman | Fixed ts-40dd17 by hand: `git branch --set-upstream-to=develop`. The missing capability is detecting the retired target. |
| ts-66bbf3 | roamancer | Hit again 2026-11-24 releasing tavern: `/` at 97% (1.6 GiB free in /tmp); pre-push hook failed until `TMPDIR=~/.cache/…`. |
| ts-abe065 | barkeep | Committed on branch sandbox; typecheck, lint, 65 tests pass. Checked by hand with Claude 2.1.330: `~` expands in the … |
| ts-84fdd2 | tavern | Staged two-browser smoke runbook (run by hand once the deploy env carries the Cloudflare vars). |
| ts-8a3099 | foreman | Hit again 2026-11-18 (pg-sourcerer coordinator): record failed on an invalid `--defect` kind after chaining `hc rm` with `;`. |
| ts-2036a4 | roamancer | 2026-11-24 cutover progress: `ops rebuild cynic` generation 93 live; exit 4 from one stale reconcile job queued by the old runner. |
| ts-6a48f8 | roamancer | Proven live: `ops switch` with the login token (no sudo) has run repeatedly on cynic, most recently 2026-11-25 (pass show infra/openbao-login). |
| ts-af2379 | roamancer | Cause corrected: tavern-staged was deployed before Tavern's first release, so its database … |
| ts-0770e5 | roamancer | Probe 2026-11-25: `git for-each-ref` skips an unreadable ref file (mode 000) with exit 0 and no warning. |

---

## 6. Git

Commits in the window, and last commit, per project (exact command from the brief):

```bash
git -C ~/build/<proj> log --since=2026-08-27 --oneline | wc -l
git -C ~/build/<proj> log -1 --format='%ci %s'
```

| project | commits (window) | last commit |
|---|---:|---|
| foreman | 701 | 2026-11-25 `fix(quota): read opencode's credentials from its database` |
| roamancer | 469 | 2026-11-25 `docs(research): OpenObserve alerts, Tavern webhooks and the signals for four rules` |
| tavern | 205 | 2026-11-25 `Merge branch 'fix/dm-go-live' into develop` |
| knowledgebase | 47 | 2026-11-16 `test(api): run the DB-backed API tests through the template harness` |
| barkeep | 16 | 2026-11-23 `docs: call the server repo tavern, not rfchat` |

---

## Unmeasured

- **Cumulative active hours per project** — `unknown`. No CLI records busy-time across CLIs. Only opencode stores per-session start/end timestamps; only foreman stores a sparse `active_minutes` per run (populated for ~322 of ~1300 runs). Reported instead as *active days* and *active hours* (distinct clock-hours), both defined above.
