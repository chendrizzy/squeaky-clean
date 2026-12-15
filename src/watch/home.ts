import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { agentHomeDir, ensureSecureDir } from "../ub/paths";
import { isStale, parse, type LockInfo } from "../ub/lock";

/** Data volume of the internal drive (user data and free space live here, not on the sealed `/`). */
export const DATA_VOLUME = "/System/Volumes/Data";
export const CONFIG_NOTICE_STAMP = "config-notice";

/**
 * Fixed internal path, never resolved: no fs calls, so it can never touch BOLT or block on a dead mount.
 * Under test: SQUEAKY_WATCH_HOME or a per-process tmp dir (the agentHomeDir pattern).
 */
export function watchHomeDir(): string {
  const underTest = Boolean(
    process.env.VITEST || process.env.NODE_ENV === "test",
  );
  const override = process.env.SQUEAKY_WATCH_HOME;
  if (override && underTest) return override;
  if (underTest)
    return path.join(os.tmpdir(), `squeaky-watch-home-test-${process.pid}`);
  return path.join(
    os.homedir(),
    "Library",
    "Application Support",
    "squeaky-clean-watch",
  );
}

export interface WatchPaths {
  home: string;
  state: string;
  stamps: string;
  events: string;
  paused: string;
  /** P4 frozen plans: `{version: 1, plans}`; written only under queue.lock */
  queue: string;
  /** lock file taken with acquireLock({home}, {name: "queue.lock"}) */
  queueLock: string;
  /** P4 hash-chained audit log */
  audit: string;
}

export function watchPaths(home = watchHomeDir()): WatchPaths {
  return {
    home,
    state: path.join(home, "state.json"),
    stamps: path.join(home, "stamps"),
    events: path.join(home, "events.jsonl"),
    paused: path.join(home, "watch.paused"),
    queue: path.join(home, "queue.json"),
    queueLock: path.join(home, "queue.lock"),
    audit: path.join(home, "audit.jsonl"),
  };
}

/** Stamp file for a drive uuid (or CONFIG_NOTICE_STAMP); only its mtime is used. */
export function stampPath(p: WatchPaths, id: string): string {
  return path.join(p.stamps, id.replace(/[^A-Za-z0-9._-]/g, "_"));
}

/**
 * Setup, install and foreground commands only (never the background tick): a real 0700 user-owned
 * directory (not a symlink), plus stamps/ and an empty stamp file per id. Existing stamps keep their mtime.
 */
export async function ensureWatchHome(
  uuids: string[] = [],
  p: WatchPaths = watchPaths(),
): Promise<void> {
  await ensureSecureDir(p.home);
  await ensureSecureDir(p.stamps);
  for (const id of [CONFIG_NOTICE_STAMP, ...uuids]) {
    const fh = await fs.promises.open(stampPath(p, id), "a", 0o600);
    await fh.close();
  }
}

/** True when `p` is on the internal Data volume (same st_dev). Doctor/setup/install check the watch home with it. */
export async function isOnInternalDrive(
  p: string,
  stat: (p: string) => Promise<{ dev: number }> = fs.promises.stat,
): Promise<boolean> {
  const [a, b] = await Promise.all([stat(p), stat(DATA_VOLUME)]);
  return a.dev === b.dev;
}

export type LockPeek =
  | { state: "free"; message: string }
  | { state: "busy"; message: string; holder: LockInfo }
  | { state: "unknown"; message: string };

export interface PeekDeps {
  readFile(p: string): Promise<string>;
  isStale(l: LockInfo): Promise<boolean>;
}

const defaultPeekDeps: PeekDeps = {
  readFile: (p) => fs.promises.readFile(p, "utf8"),
  isStale,
};

/**
 * Read-only look at agent.lock for foreground scans; never takes the lock and never calls ensureAgentHome
 * (that mkdirs on BOLT and throws when BOLT is off). An offline agent home is "free".
 */
export async function peekAgentLock(
  deps: PeekDeps = defaultPeekDeps,
): Promise<LockPeek> {
  let raw: string;
  try {
    raw = await deps.readFile(path.join(agentHomeDir(), "agent.lock"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // ENOENT covers "no lock" and a dangling symlink to an unmounted drive
    if (code === "ENOENT" || code === "ENOTDIR")
      return { state: "free", message: "not busy" };
    return {
      state: "unknown",
      message: `agent busy state unknown (${code ?? (e as Error).message}); estimate not refreshed`,
    };
  }
  const holder = parse(raw);
  // an unparseable lock is stale to acquireLock too
  if (!holder) return { state: "free", message: "not busy (stale lock)" };
  try {
    if (await deps.isStale(holder))
      return { state: "free", message: "not busy (stale lock)" };
  } catch (e) {
    return {
      state: "unknown",
      message: `agent busy state unknown (${(e as Error).message}); estimate not refreshed`,
    };
  }
  return {
    state: "busy",
    holder,
    message: "agent busy: a clean or thin is running; estimate not refreshed",
  };
}
