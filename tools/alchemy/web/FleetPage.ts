/**
 * The fleet page's view of the shared fleet component: summary, dashboards and one
 * section each for apps, jobs, nodes and runner jobs, all on one page. The Model
 * and its updates are `src/fleet/Component.ts`; this module adds only the HTML
 * elements, so `ops tui` renders the same state with its own vocabulary.
 *
 * The page is read-only: the view sends no message. Its snapshot stream is the
 * host's, provided by the entry module.
 */
import { Html } from "effect/ui/html";
import type { Message } from "../src/fleet/Component.ts";
import { Fleet } from "../src/fleet/Component.ts";
import {
  type AppRow,
  appRows,
  type DashboardLink,
  type Endpoint,
  jobDashboardUrl,
  type JobStatus,
  type NodeStatus,
  type RunnerJob,
  type Snapshot,
} from "../src/fleet/Snapshot.ts";

/** A snapshot section: its items, or why its source did not answer. */
type SnapshotSection<A> =
  | { readonly _tag: "Available"; readonly items: ReadonlyArray<A> }
  | { readonly _tag: "Unavailable"; readonly reason: string };

/** The page: the shared fleet component rendered as HTML. */
export const FleetPage = Html.component(Fleet).make({
  view: (h, model) => {
    const snapshot = model.snapshot;
    // A tick between a read's arrival and the next paint leaves the last snapshot on
    // screen; the status says whether the last read failed.
    const status =
      snapshot === null
        ? "loading"
        : model.failure === null
          ? `live · ${clock(snapshot.takenAt)}`
          : `stale · ${clock(snapshot.takenAt)}`;
    return h.div
      .class("page")
      .children(
        h.header
          .class("topbar")
          .children(
            h.div
              .class("topbar-inner")
              .children(
                h.h1.children(h.span.class("mark").attr("aria-hidden", "true"), "Fleet"),
                h.span
                  .class("live", model.failure !== null && "lost")
                  .children(h.span.class("pulse").attr("aria-hidden", "true"), status),
                snapshot !== null && Dashboards(h, snapshot.dashboards),
              ),
          ),
        h.main.children(
          model.failure !== null &&
            h.p.class("banner", "bad").children("Cannot reach the fleet service: ", model.failure),
          snapshot !== null && PageBody(h, snapshot),
        ),
      );
  },
});

/** Every section at once, in the page's two columns. */
const PageBody = (h: Html.H<Message>, snapshot: Snapshot) => [
  Summary(h, snapshot),
  h.div.class("columns").children(
    h.div.class("column").children(
      Section(h, {
        title: "Apps",
        section: mapSection(snapshot.apps, (releases) =>
          appRows(releases, available(snapshot.endpoints)),
        ),
        layout: "cards",
        rows: (apps) => apps.map((app) => AppCard(h, app)),
      }),
      Section(h, {
        title: "Jobs",
        section: snapshot.jobs,
        layout: "rows",
        rows: (jobs) =>
          jobs.map((job) =>
            JobRow(h, job, available(snapshot.dashboards), available(snapshot.endpoints)),
          ),
      }),
    ),
    h.aside.class("column").children(
      Section(h, {
        title: "Nodes",
        section: snapshot.nodes,
        layout: "stack",
        rows: (nodes) => nodes.map((node) => NodeCard(h, node)),
      }),
      Section(h, {
        title: "Runner jobs",
        section: snapshot.runner,
        layout: "rows",
        rows: (jobs) => jobs.map((job) => RunnerRow(h, job)),
      }),
    ),
  ),
];

/** Counts that say at a glance whether anything needs a look. */
const Summary = (h: Html.H<Message>, snapshot: Snapshot) => {
  const jobs = available(snapshot.jobs);
  const health = (state: JobStatus["health"]) => jobs.filter((job) => job.health === state).length;
  const active = available(snapshot.runner).filter((job) => !finished.has(job.state)).length;
  return h.section
    .class("summary")
    .children(
      Stat(h, "healthy", health("healthy"), "good"),
      Stat(h, "degraded", health("degraded"), "warn"),
      Stat(h, "down", health("down"), "bad"),
      Stat(h, "runner jobs active", active, "warn"),
    );
};

/** A count, coloured only when it is above zero. */
const Stat = (h: Html.H<Message>, label: string, value: number, tone: string) =>
  h.div
    .class("stat", value > 0 ? tone : "quiet")
    .children(h.strong.children(String(value)), h.span.children(label));

/** A link to each deployed OpenObserve dashboard, or why the page has none. */
const Dashboards = (h: Html.H<Message>, section: SnapshotSection<DashboardLink>) =>
  h.nav
    .class("dashboards")
    .children(
      section._tag === "Available"
        ? section.items.map((dashboard) =>
            h.a
              .key(dashboard.name)
              .class("button")
              .attrs({ href: dashboard.url, target: "_blank", rel: "noreferrer" })
              .children(ChartIcon(h), dashboard.title),
          )
        : h.span.class("warn").children(`dashboards unavailable: ${section.reason}`),
    );

/**
 * One snapshot section. `rows` keys each row itself; `cards` and `stack` give each
 * item its own panel, in a grid or a column, while `rows` joins them in one panel.
 */
const Section = <A>(
  h: Html.H<Message>,
  props: {
    readonly title: string;
    readonly section: SnapshotSection<A>;
    readonly layout: "rows" | "cards" | "stack";
    readonly rows: (
      items: ReadonlyArray<A>,
    ) => ReadonlyArray<Html.Element<Message, never, any, any, string>>;
  },
) =>
  h.section
    .class("section")
    .children(
      h.h2.children(
        props.title,
        props.section._tag === "Available" &&
          h.span.class("count").children(String(props.section.items.length)),
      ),
      props.section._tag === "Unavailable"
        ? h.p.class("banner", "bad").children(`unavailable: ${props.section.reason}`)
        : h.div
            .class(props.layout)
            .children(
              props.section.items.length === 0
                ? h.p.class("empty").children("none")
                : props.rows(props.section.items),
            ),
    );

const AppCard = (h: Html.H<Message>, app: AppRow) => {
  const release = app.release;
  return h.article
    .key(app.name)
    .class("panel", "app")
    .children(
      h.div
        .class("app-head")
        .children(
          h.h3.children(app.name),
          release === null
            ? h.span.class("pill", "quiet").children("not released")
            : h.span
                .class("release")
                .children(
                  h.span.class("pill").children(`#${release.deployment}`),
                  h.code.children(release.revision.slice(0, 8)),
                  h.span.class("muted").children(ago(release.deployedAt)),
                ),
        ),
      app.live.urls.length > 0 && h.div.class("links").children(Links(h, app.live.urls)),
      release !== null && h.p.class("jobs", "muted").children(release.jobs.join(" · ")),
      app.previews.map((preview) =>
        h.div
          .key(preview.stage)
          .class("preview")
          .children(
            h.span.class("pill", "accent").children("staged"),
            h.span.class("muted").children(preview.stage),
            preview.revision !== null && h.code.children(preview.revision.slice(0, 8)),
            Links(h, preview.urls),
          ),
      ),
    );
};

const JobRow = (
  h: Html.H<Message>,
  job: JobStatus,
  dashboards: ReadonlyArray<DashboardLink>,
  endpoints: ReadonlyArray<Endpoint>,
) => {
  const dashboard = jobDashboardUrl(dashboards, job.name);
  return h.article
    .key(job.name)
    .class("job")
    .children(
      h.div.class("job-head").children(
        h.span.class("dot", healthTone[job.health]).attr("title", job.health),
        h.strong.class("name").children(job.name),
        h.span.class("pill", "quiet").children(job.type),
        h.span.class("muted").children(counts(job)),
        job.version !== null && h.span.class("muted").children(`v${job.version}`),
        h.span.class("actions").children(
          Links(
            h,
            endpoints
              .filter((endpoint) => endpoint.job === job.name)
              .map((endpoint) => endpoint.url),
          ),
          job.nomadUiUrl !== null &&
            h.a
              .class("chip")
              .attrs({
                href: job.nomadUiUrl,
                target: "_blank",
                rel: "noreferrer",
                title: `Open ${job.name} in Nomad`,
              })
              .children("nomad", ExternalIcon(h)),
          dashboard !== undefined &&
            h.a
              .class("chip")
              .attrs({
                href: dashboard,
                target: "_blank",
                rel: "noreferrer",
                title: "OpenObserve",
              })
              .children(ChartIcon(h), "metrics"),
        ),
      ),
      h.code
        .class("image")
        .attr("title", job.images.join("\n"))
        .children(job.images.map(shortImage).join(" ")),
      // One snapshot read can report the same check from several allocations, so
      // the position keeps the rows unique.
      job.checks
        .filter((check) => check.status !== "success")
        .map((check, position) =>
          h.p
            .key(`${position}:${check.service}`)
            .class("note", "bad")
            .children(`check ${check.service}: ${check.status}`),
        ),
    );
};

const NodeCard = (h: Html.H<Message>, node: NodeStatus) => {
  const memory = node.memoryBytes;
  return h.article
    .key(node.name)
    .class("panel", "node")
    .children(
      h.div
        .class("node-head")
        .children(
          h.h3.children(node.name),
          h.span.class("pill", node.status === "ready" ? "good" : "bad").children(node.status),
          !node.eligible && h.span.class("pill", "warn").children("ineligible"),
        ),
      Meter(h, {
        label: "CPU used",
        fraction: node.cpuPercent === null ? null : node.cpuPercent / 100,
      }),
      Meter(h, {
        label: "Memory used",
        fraction: memory === null ? null : memory.used / memory.total,
        ...(memory === null ? {} : { detail: `${gib(memory.used)} / ${gib(memory.total)}` }),
      }),
      Meter(h, {
        label: "CPU reserved",
        fraction: node.reservedCpuShares.used / node.reservedCpuShares.total,
        detail: `${node.reservedCpuShares.used} / ${node.reservedCpuShares.total} MHz`,
      }),
      Meter(h, {
        label: "Memory reserved",
        fraction: node.reservedMemoryMB.used / node.reservedMemoryMB.total,
        detail: `${node.reservedMemoryMB.used} / ${node.reservedMemoryMB.total} MB`,
      }),
      node.disks
        .filter((disk) => disk.mount !== "/nix/store")
        .map((disk) =>
          Meter(h, {
            label: `Disk ${disk.mount}`,
            fraction: disk.bytes.used / disk.bytes.total,
            detail: `${gib(disk.bytes.used)} / ${gib(disk.bytes.total)}`,
          }),
        ),
    );
};

/** A bar for a share of a whole; null when the node did not measure it. */
const Meter = (
  h: Html.H<Message>,
  props: {
    readonly label: string;
    readonly fraction: number | null;
    readonly detail?: string;
  },
) => {
  const percent = props.fraction === null ? null : Math.round(props.fraction * 100);
  return h.div
    .key(props.label)
    .class("meter")
    .children(
      h.span.class("label").children(props.label),
      h.span.class("muted", "detail").children(props.detail ?? ""),
      h.span.class("num", level(percent)).children(percent === null ? "?" : `${percent}%`),
      h.div
        .class("bar")
        .children(h.div.class("fill", level(percent)).style({ width: `${percent ?? 0}%` })),
    );
};

const RunnerRow = (h: Html.H<Message>, job: RunnerJob) =>
  h.div
    .key(String(job.id))
    .class("runner")
    .children(
      h.span.class("dot", stateTone[job.state]).attr("title", job.state),
      h.strong.children(job.command),
      h.span
        .class("subject")
        .attr("title", job.subject ?? "")
        .children(job.subject ?? ""),
      h.span
        .class("when", "muted")
        .children(
          job.exitCode !== null &&
            job.exitCode !== 0 &&
            h.span.class("bad").children(`exit ${job.exitCode} · `),
          ago(job.createdAt),
          duration(job) !== "" && ` · ${duration(job)}`,
        ),
    );

/**
 * One chip per address. Its full URL is the chip's tooltip. The same address can
 * appear twice for one row, so the position keeps the keys unique.
 */
const Links = (h: Html.H<Message>, urls: ReadonlyArray<string>) =>
  urls.map((url, position) =>
    h.a
      .key(`${position}:${url}`)
      .class("chip")
      .attrs({ href: url, target: "_blank", rel: "noreferrer", title: url })
      .children(linkLabel(url), ExternalIcon(h)),
  );

// Tailnet addresses share the control host's Serve name and differ only by port.
const linkLabel = (url: string) => {
  const parsed = new URL(url);
  return parsed.hostname.endsWith(".ts.net") ? `tailnet :${parsed.port || "443"}` : parsed.host;
};

const ExternalIcon = (h: Html.H<Message>) =>
  h.svg
    .class("icon")
    .attrs({ viewBox: "0 0 16 16", "aria-hidden": "true" })
    .children(h.path.attr("d", "M6 3h7v7M13 3 4 12"));

const ChartIcon = (h: Html.H<Message>) =>
  h.svg
    .class("icon")
    .attrs({ viewBox: "0 0 16 16", "aria-hidden": "true" })
    .children(h.path.attr("d", "M2 13h12M4 10l3-3 2 2 4-5"));

const mapSection = <A, B>(
  section: SnapshotSection<A>,
  f: (items: ReadonlyArray<A>) => ReadonlyArray<B>,
): SnapshotSection<B> =>
  section._tag === "Available" ? { _tag: "Available", items: f(section.items) } : section;

const available = <A>(section: SnapshotSection<A>): ReadonlyArray<A> =>
  section._tag === "Available" ? section.items : [];

const healthTone: Record<JobStatus["health"], string> = {
  healthy: "good",
  degraded: "warn",
  down: "bad",
  stopped: "quiet",
};

const stateTone: Record<RunnerJob["state"], string> = {
  queued: "warn",
  starting: "warn",
  running: "warn",
  succeeded: "good",
  failed: "bad",
  interrupted: "bad",
  canceled: "quiet",
};

const finished = new Set<RunnerJob["state"]>(["succeeded", "failed", "interrupted", "canceled"]);

// Bars turn amber at 75% and red at 90%.
const level = (percent: number | null) =>
  percent === null ? "quiet" : percent >= 90 ? "bad" : percent >= 75 ? "warn" : "good";

const counts = (job: JobStatus) =>
  [
    `${job.running} running`,
    ...(job.starting > 0 ? [`${job.starting} starting`] : []),
    ...(job.queued > 0 ? [`${job.queued} queued`] : []),
  ].join(", ");

// "registry.cluster:5000/giglist@sha256:669d73ef…" -> "giglist@669d73ef".
const shortImage = (image: string) => {
  const [name = image, digest] = image.split("@sha256:");
  const short = name.split("/").at(-1) ?? name;
  return digest === undefined ? short : `${short}@${digest.slice(0, 8)}`;
};

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GiB`;

const clock = (iso: string) => new Date(iso).toLocaleTimeString();

const ago = (iso: string) => {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
};

const duration = (job: RunnerJob) => {
  if (job.startedAt === null) return "";
  const end = job.finishedAt === null ? Date.now() : Date.parse(job.finishedAt);
  const seconds = Math.round((end - Date.parse(job.startedAt)) / 1000);
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
};
