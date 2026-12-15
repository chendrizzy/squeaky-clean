import * as fsp from "fs/promises";
import * as os from "os";
import { config as userConfig } from "../config";
import {
  parseDiskWatch,
  thresholdBytes,
  type DiskWatchConfig,
  type NotifierBackend,
  type WatchVolumeConfig,
} from "./config";
import {
  CONFIG_NOTICE_STAMP,
  ensureWatchHome,
  watchPaths,
  type WatchPaths,
} from "./home";
import {
  defaultVolumeDeps,
  enumerateVolumes,
  freeBytes,
  type Mounted,
  type VolumeDeps,
} from "./volumes";
import * as store from "./state";
import type { DriveState, Estimate, WatchState } from "./state";
import type { Plan, Queue } from "./types";
import {
  groupFor,
  NOTIFY_TITLE,
  postNotification,
  sanitizeName,
  type Notice,
} from "./notify";

const GiB = 1024 ** 3;
const HOUR = 3_600_000;
const BOOT_GRACE_SEC = 600;
const ESTIMATE_MAX_AGE_MS = 24 * HOUR;
const SCAN_BACKOFF_MS = HOUR;
const CONFIG_NOTICE_EVERY_MS = 24 * HOUR;
const DEADLINE_MS = 20_000;

export interface CheckMode {
  background: boolean;
  dryRun: boolean;
  /** `status`: write state and estimates, but post nothing and leave every throttle alone */
  noNotify?: boolean;
}

/** One low drive to measure; the scanner counts only bytes on that drive. */
export interface ScanTarget {
  uuid: string;
  mount: string;
  containerRef: string | null;
  excludeCleaners: string[];
}
export type ScanResult =
  | { bytes: number; partial: boolean }
  | { skipped: string };
/** Foreground only; the CLI passes a lazy `import("./estimate")` wrapper. Never set for a background tick. */
export type EstimateScanner = (
  targets: ScanTarget[],
) => Promise<Record<string, ScanResult>>;

export type StoreDeps = Pick<
  typeof store,
  | "readState"
  | "writeStateAtomic"
  | "touchStamp"
  | "stampTime"
  | "appendEvent"
  | "readPause"
>;

export interface CheckDeps {
  now(): number;
  uptimeSec(): number;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  paths: WatchPaths;
  /** whole user config, strict (throws when unreadable or corrupt) */
  loadConfig(): unknown | Promise<unknown>;
  volumes: VolumeDeps;
  post(
    n: Notice,
    backend: NotifierBackend,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  store: StoreDeps;
  /** read-only view of queue.json; absent or throwing = no plans */
  readQueue?(paths: WatchPaths): Promise<Queue>;
  scan?: EstimateScanner;
  /** foreground only: creates the watch home and stamp files */
  ensureHome?(uuids: string[]): Promise<void>;
  stderr(line: string): void;
  deadlineMs?: number;
  exit?(code: number): void;
}

export function defaultCheckDeps(): CheckDeps {
  const paths = watchPaths();
  return {
    now: Date.now,
    uptimeSec: os.uptime,
    env: process.env,
    platform: process.platform,
    paths,
    loadConfig: () => userConfig.loadStrictAsync(),
    volumes: defaultVolumeDeps,
    post: (n, b) => postNotification(n, b),
    store,
    readQueue: readQueueFile,
    ensureHome: (uuids) => ensureWatchHome(uuids, paths),
    stderr: (l) => process.stderr.write(l + "\n"),
  };
}

/**
 * Read-only, never throws, never renames a corrupt file (the writers own that). Kept local so the
 * tick imports nothing heavy; the queue.ts reader is the same shape.
 */
async function readQueueFile(paths: WatchPaths): Promise<Queue> {
  try {
    const q = JSON.parse(await fsp.readFile(paths.queue, "utf8")) as Queue;
    return q?.version === 1 && Array.isArray(q.plans)
      ? q
      : { version: 1, plans: [] };
  } catch {
    return { version: 1, plans: [] };
  }
}

// ---------- pure decision ----------

export interface DecideInput {
  cfg: DiskWatchConfig;
  prev: WatchState;
  mounted: Mounted[];
  /** mount paths whose lstat/diskutil failed this tick */
  unknownMounts: string[];
  /** free bytes by mount; null = unknown */
  free: Record<string, number | null>;
  /** stamp mtime (ms) by volume id */
  stamps: Record<string, number | null>;
  now: number;
  uptimeSec: number;
  /** frozen plans (read only); absent = none */
  queue?: Queue;
}

export interface Edge {
  uuid: string;
  kind: "state" | "presence";
  from: string;
  to: string;
}

export interface Decision {
  drives: Record<string, DriveState>;
  /** container primaries (first configured member) whose banner is due */
  notify: string[];
  /** subset of notify: some member is level 2, so the banner says "Run: squeaky watch review" */
  review: string[];
  /** primaries of mounted, low containers: estimate candidates */
  low: string[];
  edges: Edge[];
}

const iso = (t: number) => new Date(t).toISOString();
const ms = (s: string | null | undefined) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? null : t;
};

/** max(state value, stamp mtime); a time later than now (clock went back) counts as never. */
export function throttleTime(
  stateValue: string | null | undefined,
  stamp: number | null | undefined,
  now: number,
): number | null {
  const ts = [ms(stateValue), stamp ?? null].filter(
    (t): t is number => t !== null && t <= now,
  );
  return ts.length ? Math.max(...ts) : null;
}

export function inQuietHours(
  q: DiskWatchConfig["quietHours"],
  now: number,
): boolean {
  if (!q) return false;
  const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const d = new Date(now);
  const m = d.getHours() * 60 + d.getMinutes();
  const a = toMin(q.start);
  const b = toMin(q.end);
  if (a === b) return false;
  return a < b ? m >= a && m < b : m >= a || m < b;
}

const blankDrive = (): DriveState => ({
  status: "ok",
  presence: "offline",
  freeBytes: null,
  thresholdBytes: 0,
  mount: null,
  dev: null,
  containerRef: null,
  volumeName: null,
  lastSeenAt: null,
  lowSince: null,
  lastNotifiedAt: null,
  estimate: null,
  scanBackoffUntil: null,
});

/** Groups configured drives by APFS container: one free figure, the strictest threshold, the lowest non-zero level. */
export function decide(input: DecideInput): Decision {
  const { cfg, prev, now } = input;
  const out: Decision = {
    drives: {},
    notify: [],
    review: [],
    low: [],
    edges: [],
  };
  const byUuid = new Map(
    input.mounted.filter((m) => m.uuid).map((m) => [m.uuid as string, m]),
  );
  const groups = new Map<string, WatchVolumeConfig[]>();
  for (const v of cfg.volumes) {
    const cref = byUuid.get(v.id)?.containerRef;
    const key = cref ? `c:${cref}` : `v:${v.id}`;
    groups.set(key, [...(groups.get(key) ?? []), v]);
  }
  const quiet = inQuietHours(cfg.quietHours, now);
  const margin = cfg.defaults.rearmMarginPct / 100;
  const renotifyMs = cfg.defaults.renotifyHours * HOUR;

  for (const members of groups.values()) {
    const primary = members[0];
    const p = { ...blankDrive(), ...prev.drives[primary.id] };
    const m = members.map((v) => byUuid.get(v.id)).find(Boolean);
    const thr = Math.max(
      ...members.map((v) =>
        thresholdBytes(v, byUuid.get(v.id)?.totalBytes ?? 0),
      ),
    );
    const levels = members.map((v) => v.level).filter((l) => l > 0);
    const level = levels.length ? Math.min(...levels) : 0;
    const deferred = (input.queue?.plans ?? []).some(
      (pl: Plan) =>
        members.some((v) => v.id === pl.drive.uuid) &&
        Date.parse(pl.expiresAt) > now &&
        Date.parse(pl.deferredUntil ?? "") > now,
    );
    const free = m ? (input.free[m.mount] ?? null) : null;
    const presence: DriveState["presence"] = m
      ? free === null
        ? "unknown"
        : "mounted"
      : p.mount && input.unknownMounts.includes(p.mount)
        ? "unknown"
        : "offline";

    let status = p.status;
    if (presence === "mounted" && free !== null) {
      if (free < thr) status = "low";
      else if (!(p.status === "low" && free <= thr * (1 + margin)))
        status = "ok";
    }
    if (status !== p.status)
      out.edges.push({
        uuid: primary.id,
        kind: "state",
        from: p.status,
        to: status,
      });
    if (presence !== p.presence && prev.drives[primary.id])
      out.edges.push({
        uuid: primary.id,
        kind: "presence",
        from: p.presence,
        to: presence,
      });
    const lowSince =
      status === "low" ? (p.status === "low" && p.lowSince) || iso(now) : null;

    if (status === "low" && presence === "mounted") {
      out.low.push(primary.id);
      const last = throttleTime(
        p.lastNotifiedAt,
        input.stamps[primary.id],
        now,
      );
      if (
        level >= 1 &&
        cfg.notify !== "off" &&
        (last === null || now - last >= renotifyMs) &&
        !quiet &&
        !deferred &&
        input.uptimeSec > BOOT_GRACE_SEC
      ) {
        out.notify.push(primary.id);
        if (members.some((v) => v.level === 2)) out.review.push(primary.id);
      }
    }

    for (const v of members) {
      const own = byUuid.get(v.id);
      const base = { ...blankDrive(), ...prev.drives[v.id] };
      out.drives[v.id] = {
        ...base,
        status,
        presence: own ? presence : v === primary ? presence : "offline",
        freeBytes: presence === "mounted" ? free : base.freeBytes,
        thresholdBytes: thr,
        mount: own?.mount ?? base.mount,
        dev: own?.dev ?? base.dev,
        containerRef: own?.containerRef ?? base.containerRef,
        volumeName: own?.volumeName ?? base.volumeName,
        lastSeenAt: own ? iso(now) : base.lastSeenAt,
        lowSince,
      };
    }
  }
  return out;
}

// ---------- notification text ----------

export function fmtGiB(bytes: number): string {
  const g = bytes / GiB;
  return `${g < 10 ? g.toFixed(1) : Math.round(g)} GiB`;
}

export function fmtAge(ageMs: number): string {
  const a = Math.max(0, ageMs);
  if (a < HOUR) return `${Math.max(1, Math.round(a / 60_000))} min`;
  if (a < 48 * HOUR) return `${Math.round(a / HOUR)} h`;
  return `${Math.round(a / (24 * HOUR))} days`;
}

/** One fixed template per case; an old estimate is shown with its age, never dropped. */
export function estimateClause(
  e: Estimate | null,
  now: number,
  minBytes = GiB,
): string {
  if (!e) return "Run squeaky watch check to measure what can be cleared.";
  const age = fmtAge(now - Date.parse(e.measuredAt));
  if (e.partial)
    return `At least ${fmtGiB(e.bytes)} can be cleared (partial scan, measured ${age} ago).`;
  if (e.bytes < minBytes)
    return "Nothing safe to free automatically; large items need a manual look.";
  return `About ${fmtGiB(e.bytes)} can be cleared (measured ${age} ago).`;
}

/** Current VolumeName, with the configured label in brackets when it differs. */
export function displayName(d: DriveState, label?: string): string {
  const name = sanitizeName(d.volumeName ?? label ?? "drive");
  const lbl = label ? sanitizeName(label) : "";
  return lbl && lbl !== name ? `${name} [${lbl}]` : name;
}

export function noticeText(
  d: DriveState,
  label: string | undefined,
  now: number,
  opts: { review?: boolean; minUsefulGiB?: number } = {},
): string {
  const min = (opts.minUsefulGiB ?? 1) * GiB;
  return `${displayName(d, label)} has ${fmtGiB(d.freeBytes ?? 0)} free (minimum ${fmtGiB(d.thresholdBytes)}). ${estimateClause(d.estimate, now, min)} Run: squeaky watch ${opts.review ? "review" : "status"}`;
}

export const CONFIG_NOTICE_TEXT =
  "squeaky watch: config invalid, run squeaky watch doctor";

// ---------- the tick ----------

export interface NoticeOutcome {
  id: string;
  message: string;
  posted: boolean;
  error?: string;
}

export interface CheckResult {
  skipped?: "platform" | "off" | "paused" | "disabled";
  configError?: string;
  warnings: string[];
  drives: Record<string, DriveState>;
  notices: NoticeOutcome[];
  /** per-drive estimate messages (skipped, failed) from a foreground scan */
  scans: Record<string, string>;
  stateWritten: boolean;
}

function armDeadline(deps: CheckDeps): () => void {
  const t = setTimeout(() => {
    deps.stderr("watch: tick deadline");
    (deps.exit ?? process.exit)(0);
  }, deps.deadlineMs ?? DEADLINE_MS);
  t.unref?.();
  return () => clearTimeout(t);
}

/**
 * `watch check`. Background: statfs and the stored estimate only (never scans, never reads a lock,
 * never touches the agent home), under a 20 s deadline. Dry-run: no writes, no notifications.
 */
export async function runCheck(
  mode: CheckMode,
  deps: CheckDeps = defaultCheckDeps(),
): Promise<CheckResult> {
  const disarm = mode.background ? armDeadline(deps) : () => undefined;
  try {
    return await tick(mode, deps);
  } finally {
    disarm();
  }
}

async function tick(mode: CheckMode, deps: CheckDeps): Promise<CheckResult> {
  const res: CheckResult = {
    warnings: [],
    drives: {},
    notices: [],
    scans: {},
    stateWritten: false,
  };
  const now = deps.now();
  const { paths, store: st } = deps;
  if (deps.platform !== "darwin") return { ...res, skipped: "platform" };
  if (deps.env.SQUEAKY_WATCH_OFF === "1") return { ...res, skipped: "off" };
  if (await st.readPause(paths, now)) return { ...res, skipped: "paused" };

  let raw: unknown = undefined;
  let parsed: ReturnType<typeof parseDiskWatch>;
  try {
    raw = await deps.loadConfig();
    parsed = parseDiskWatch((raw as { diskWatch?: unknown } | null)?.diskWatch);
  } catch (e) {
    parsed = { ok: false, error: (e as Error).message };
  }
  const events: Record<string, unknown>[] = [];
  const ev = (e: Record<string, unknown>) =>
    events.push({ at: iso(now), ...e });
  const flush = async () => {
    if (mode.dryRun) return;
    for (const e of events) await st.appendEvent(paths, e);
  };

  if (!parsed.ok) {
    res.configError = parsed.error;
    if (!mode.background) return res; // the terminal shows the error
    const state = await st.readState(paths, { dryRun: mode.dryRun, now });
    const last = throttleTime(
      state.configNoticeAt,
      await st.stampTime(paths, CONFIG_NOTICE_STAMP),
      now,
    );
    if (last !== null && now - last < CONFIG_NOTICE_EVERY_MS) return res;
    const outcome: NoticeOutcome = {
      id: CONFIG_NOTICE_STAMP,
      message: CONFIG_NOTICE_TEXT,
      posted: false,
    };
    res.notices.push(outcome);
    if (mode.dryRun) return res;
    state.configNoticeAt = iso(now);
    if (!(await saveThrottle(deps, state, [CONFIG_NOTICE_STAMP], now)).size) {
      deps.stderr("watch: could not save the notice throttle; nothing posted");
      return res;
    }
    const n = (raw as { diskWatch?: { notifier?: unknown } } | null)?.diskWatch
      ?.notifier;
    const backend =
      n === "osascript" || n === "terminal-notifier" ? n : state.lastNotifier;
    if (!backend) outcome.error = "no notifier saved";
    else {
      const r = await deps.post(
        {
          group: groupFor("config"),
          title: NOTIFY_TITLE,
          message: CONFIG_NOTICE_TEXT,
        },
        backend,
      );
      outcome.posted = r.ok;
      if (!r.ok) outcome.error = r.error;
    }
    ev({ type: "config-invalid", error: parsed.error, posted: outcome.posted });
    await flush();
    return res;
  }

  const cfg = parsed.config;
  res.warnings = parsed.warnings;
  if (!cfg.enabled) return { ...res, skipped: "disabled" };
  const ids = cfg.volumes.map((v) => v.id);
  if (!mode.background && !mode.dryRun && deps.ensureHome)
    await deps
      .ensureHome(ids)
      .catch((e: Error) => deps.stderr(`watch: watch home: ${e.message}`));

  const prev = await st.readState(paths, { dryRun: mode.dryRun, now });
  let queue: Queue = { version: 1, plans: [] };
  try {
    queue = (await deps.readQueue?.(paths)) ?? queue;
  } catch {
    /* unreadable queue = no plan */
  }
  const en = await enumerateVolumes(prev.volumeCache, deps.volumes);
  const wanted = new Set(ids);
  const free: Record<string, number | null> = {};
  await Promise.all(
    en.mounted
      .filter((m) => m.uuid && wanted.has(m.uuid))
      .map(async (m) => {
        free[m.mount] = await freeBytes(m.mount, deps.volumes);
      }),
  );
  const stamps: Record<string, number | null> = {};
  for (const id of ids) stamps[id] = await st.stampTime(paths, id);

  const d = decide({
    cfg,
    prev,
    mounted: en.mounted,
    unknownMounts: en.unknown,
    free,
    stamps,
    now,
    uptimeSec: deps.uptimeSec(),
    queue,
  });
  const state: WatchState = {
    ...prev,
    lastTickAt: iso(now),
    lastNotifier: cfg.notifier ?? prev.lastNotifier,
    drives: { ...prev.drives, ...d.drives },
    volumeCache: en.cache,
  };
  for (const e of d.edges)
    ev({ type: e.kind, uuid: e.uuid, from: e.from, to: e.to });
  for (const m of en.newIdentities)
    ev({
      type: "drive-identity",
      uuid: m.uuid,
      name: m.volumeName,
      mount: m.mount,
    });

  if (!mode.background && !mode.dryRun && deps.scan)
    await refreshEstimates(cfg, d.low, state, now, deps.scan, res, ev);

  const labels = new Map(cfg.volumes.map((v) => [v.id, v.label]));
  const due = d.notify.map((id) => ({
    id,
    message: noticeText(state.drives[id], labels.get(id), now, {
      review: d.review.includes(id),
      minUsefulGiB: cfg.defaults.minUsefulGiB,
    }),
  }));
  res.drives = state.drives;
  if (mode.dryRun || mode.noNotify) {
    if (mode.noNotify && !mode.dryRun) {
      try {
        await st.writeStateAtomic(paths, state);
        res.stateWritten = true;
      } catch (e) {
        ev({ type: "state-write-failed", error: (e as Error).message });
      }
      await flush();
    }
    res.notices = due.map((n) => ({ ...n, posted: false }));
    return res;
  }

  // save the throttle, then post; never the other way round
  for (const n of due) state.drives[n.id].lastNotifiedAt = iso(now);
  const saved = due.length
    ? await saveThrottle(
        deps,
        state,
        due.map((n) => n.id),
        now,
      )
    : new Set<string>();
  if (due.length && !saved.size)
    deps.stderr(
      "watch: could not save the notification throttle; nothing posted",
    );
  for (const n of due) {
    const outcome: NoticeOutcome = { ...n, posted: false };
    res.notices.push(outcome);
    if (!saved.has(n.id)) continue;
    if (!cfg.notifier) outcome.error = "no notifier saved";
    else {
      const r = await deps.post(
        { group: groupFor(n.id), title: NOTIFY_TITLE, message: n.message },
        cfg.notifier,
      );
      outcome.posted = r.ok;
      if (!r.ok) outcome.error = r.error;
    }
    if (!outcome.posted && !state.notifierFailing)
      ev({ type: "notifier-failing", uuid: n.id, error: outcome.error });
    state.notifierFailing = !outcome.posted;
    ev({ type: "notify", uuid: n.id, posted: outcome.posted });
  }

  try {
    await st.writeStateAtomic(paths, state);
    res.stateWritten = true;
  } catch (e) {
    ev({ type: "state-write-failed", error: (e as Error).message });
  }
  res.drives = state.drives;
  await flush();
  return res;
}

/**
 * Stamps every id, then writes the whole state. The stamp always goes first and always lands: a
 * foreground run that wrote a stale state can erase lastNotifiedAt, but max(state, stamp) survives.
 * Returns the ids whose throttle is saved (either way).
 */
async function saveThrottle(
  deps: CheckDeps,
  state: WatchState,
  ids: string[],
  now: number,
): Promise<Set<string>> {
  const stamped = new Set<string>();
  for (const id of ids) {
    try {
      await deps.store.touchStamp(deps.paths, id, now);
      stamped.add(id);
    } catch {
      /* the state write below may still save it */
    }
  }
  try {
    await deps.store.writeStateAtomic(deps.paths, state);
    return new Set(ids);
  } catch {
    return stamped; // neither saved: no banner for this one
  }
}

async function refreshEstimates(
  cfg: DiskWatchConfig,
  low: string[],
  state: WatchState,
  now: number,
  scan: EstimateScanner,
  res: CheckResult,
  ev: (e: Record<string, unknown>) => void,
): Promise<void> {
  const byId = new Map(cfg.volumes.map((v) => [v.id, v]));
  const targets: ScanTarget[] = low
    .filter((id) => {
      const d = state.drives[id];
      const measured = ms(d.estimate?.measuredAt);
      const backoff = ms(d.scanBackoffUntil);
      return (
        d.mount &&
        (measured === null ||
          now - measured >= ESTIMATE_MAX_AGE_MS ||
          measured > now) &&
        !(backoff !== null && backoff > now)
      );
    })
    .map((id) => ({
      uuid: id,
      mount: state.drives[id].mount as string,
      containerRef: state.drives[id].containerRef,
      excludeCleaners: byId.get(id)?.excludeCleaners ?? [],
    }));
  if (!targets.length) return;
  let results: Record<string, ScanResult>;
  try {
    results = await scan(targets);
  } catch (e) {
    for (const t of targets) {
      state.drives[t.uuid].scanBackoffUntil = iso(now + SCAN_BACKOFF_MS);
      res.scans[t.uuid] = `estimate failed: ${(e as Error).message}`;
    }
    ev({ type: "scan-failed", error: (e as Error).message });
    return;
  }
  for (const t of targets) {
    const r = results[t.uuid];
    const d = state.drives[t.uuid];
    if (!r) continue;
    if ("skipped" in r) {
      res.scans[t.uuid] = r.skipped; // agent busy: not a failure, no backoff
      continue;
    }
    d.estimate = { bytes: r.bytes, measuredAt: iso(now), partial: r.partial };
    d.scanBackoffUntil = r.partial ? iso(now + SCAN_BACKOFF_MS) : null;
  }
}
