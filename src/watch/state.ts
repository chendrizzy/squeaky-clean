import * as fs from "fs";
import * as path from "path";
import { stampPath, type WatchPaths } from "./home";
import type { VolumeCacheEntry } from "./volumes";
import type { NotifierBackend } from "./config";

export interface Estimate {
  bytes: number;
  measuredAt: string;
  partial: boolean;
}

export interface DriveState {
  /** hysteresis memory: only a real free-space reading moves it */
  status: "ok" | "low";
  presence: "mounted" | "unknown" | "offline";
  freeBytes: number | null;
  thresholdBytes: number;
  mount: string | null;
  dev: number | null;
  containerRef: string | null;
  volumeName: string | null;
  lastSeenAt: string | null;
  lowSince: string | null;
  lastNotifiedAt: string | null;
  estimate: Estimate | null;
  scanBackoffUntil: string | null;
}

export interface WatchState {
  version: 1;
  lastTickAt: string | null;
  configNoticeAt: string | null;
  /** last notifier the config named; used for the "config invalid" notice when the config cannot be read */
  lastNotifier: NotifierBackend | null;
  notifierFailing: boolean;
  drives: Record<string, DriveState>;
  volumeCache: Record<string, VolumeCacheEntry>;
}

export const emptyState = (): WatchState => ({
  version: 1,
  lastTickAt: null,
  configNoticeAt: null,
  lastNotifier: null,
  notifierFailing: false,
  drives: {},
  volumeCache: {},
});

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Missing → empty. Corrupt → renamed to state.json.corrupt-<ts> (unless dryRun) and empty.
 */
export async function readState(
  p: WatchPaths,
  opts: { dryRun?: boolean; now?: number } = {},
): Promise<WatchState> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(p.state, "utf8");
  } catch {
    return emptyState();
  }
  try {
    const j = JSON.parse(raw) as unknown;
    if (isObj(j) && j.version === 1 && isObj(j.drives) && isObj(j.volumeCache))
      return { ...emptyState(), ...(j as Partial<WatchState>) } as WatchState;
  } catch {
    /* fallthrough */
  }
  if (!opts.dryRun)
    await fs.promises
      .rename(p.state, `${p.state}.corrupt-${opts.now ?? Date.now()}`)
      .catch(() => undefined);
  return emptyState();
}

/** Temp file in the same dir, then rename. Throws (ENOSPC, EACCES, missing home…). */
export async function writeStateAtomic(
  p: WatchPaths,
  s: WatchState,
): Promise<void> {
  const tmp = path.join(
    path.dirname(p.state),
    `.state.json.${process.pid}.tmp`,
  );
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(s, null, 2), {
      mode: 0o600,
    });
    await fs.promises.rename(tmp, p.state);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/** utimes the stamp to now: metadata only, so it normally works on a full disk. Throws when the stamp is missing. */
export async function touchStamp(
  p: WatchPaths,
  id: string,
  now: number,
): Promise<void> {
  const t = new Date(now);
  await fs.promises.utimes(stampPath(p, id), t, t);
}

/** Stamp mtime in ms, or null. */
export async function stampTime(
  p: WatchPaths,
  id: string,
): Promise<number | null> {
  try {
    return (await fs.promises.stat(stampPath(p, id))).mtimeMs;
  } catch {
    return null;
  }
}

/** One JSON line; best effort. */
export async function appendEvent(
  p: WatchPaths,
  ev: Record<string, unknown>,
): Promise<void> {
  await fs.promises
    .appendFile(p.events, JSON.stringify(ev) + "\n", { mode: 0o600 })
    .catch(() => undefined);
}

export interface PauseInfo {
  until: string | null;
  by: string;
}

/** The active pause, or null. A pause file that cannot be parsed counts as paused (pausing only makes it safer). */
export async function readPause(
  p: WatchPaths,
  now: number,
): Promise<PauseInfo | null> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(p.paused, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : { until: null, by: "unreadable pause file" };
  }
  try {
    const j = JSON.parse(raw) as Partial<PauseInfo>;
    if (j.until === null || j.until === undefined)
      return { until: null, by: j.by ?? "cli" };
    const t = Date.parse(String(j.until));
    if (Number.isNaN(t)) return { until: null, by: "unparseable pause file" };
    return t > now ? { until: String(j.until), by: j.by ?? "cli" } : null;
  } catch {
    return { until: null, by: "unparseable pause file" };
  }
}

export async function writePause(
  p: WatchPaths,
  until: string | null,
): Promise<void> {
  await fs.promises.writeFile(p.paused, JSON.stringify({ until, by: "cli" }), {
    mode: 0o600,
  });
  await fs.promises.chmod(p.paused, 0o600);
}

export async function removePause(p: WatchPaths): Promise<void> {
  await fs.promises.unlink(p.paused).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
}
