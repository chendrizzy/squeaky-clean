// Foreground-only "how much can be cleared" estimate for squeaky watch (P3 plan §4.3).
// Never imported by a background tick; the real scanner is a lazy import inside defaultScan.
import type { ClearResult } from "../types";

export const ESTIMATE_MAX_AGE_MS = 24 * 3600_000;
export const CLEANER_BUDGET_MS = 60_000;
export const SCAN_BACKOFF_MS = 3600_000;
export const NOTHING_SAFE_BYTES = 1024 ** 3;

/** Stored per drive in state.json. measuredAt and scanBackoffUntil are ISO strings. */
export interface Estimate {
  bytes: number;
  measuredAt: string;
  partial: boolean;
}

/** One drive to estimate; `volumes` are volumeOf() labels whose bytes sit on it ("/" = internal). */
export interface EstimateTarget {
  id: string;
  volumes: string[];
}

/** Shape of Lane A's peekAgentLock() result. */
export type LockPeek =
  | { state: "free" }
  | { state: "busy" | "unknown"; message?: string };

/** One cleaner's dry run: its results, as `clean --dry-run` would see them. */
export type ScanFn = (cleanerId: string) => Promise<ClearResult[]>;
export type Aggregate = (
  results: ClearResult[],
) => Promise<Record<string, number>>;

export interface EstimateDeps {
  now: () => number;
  peekAgentLock: () => Promise<LockPeek>;
  scan?: ScanFn;
  aggregate?: Aggregate;
  budgetMs?: number;
}

export type EstimateOutcome =
  | { status: "skipped"; message: string }
  | {
      status: "done";
      estimates: Record<string, Estimate>;
      partial: boolean;
      scanBackoffUntil?: string;
    };

/** An unreadable or future time (the clock went back) counts as "never". */
function ageMs(iso: string | undefined, now: number): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) && t <= now ? now - t : null;
}

/** True when a foreground command should re-scan this drive. */
export function needsRefresh(
  prev: Estimate | undefined,
  scanBackoffUntil: string | undefined,
  now: number,
): boolean {
  const until = scanBackoffUntil ? Date.parse(scanBackoffUntil) : NaN;
  // A backoff further out than the fixed window can only come from a clock that went back.
  if (Number.isFinite(until) && until > now && until - now <= SCAN_BACKOFF_MS)
    return false;
  const age = prev ? ageMs(prev.measuredAt, now) : null;
  return age === null || age > ESTIMATE_MAX_AGE_MS;
}

async function defaultScan(cleanerId: string): Promise<ClearResult[]> {
  const { cacheManager } = await import("../cleaners");
  return cacheManager.cleanAllCaches({
    dryRun: true,
    include: [cleanerId],
    criteria: { safetyTiers: ["safe", "probably-safe"] },
  });
}

async function defaultAggregate(results: ClearResult[]) {
  const { aggregateVolumeBreakdown } = await import("../utils/volumes");
  return aggregateVolumeBreakdown(results, true);
}

const TIMED_OUT = Symbol("timeout");

function race<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Dry-run every cleaner in `include` (one at a time, each raced against the budget) and
 * sum the bytes that sit on each target's volumes. A timeout or failure marks the result
 * partial and sets a 1 h backoff. shortcut: a timed-out dry run is ignored, not cancelled.
 */
export async function refreshEstimates(
  include: string[],
  targets: EstimateTarget[],
  deps: EstimateDeps,
): Promise<EstimateOutcome> {
  const lock = await deps.peekAgentLock();
  if (lock.state === "busy") {
    return {
      status: "skipped",
      message: "agent busy: a clean or thin is running; estimate not refreshed",
    };
  }
  if (lock.state === "unknown") {
    return {
      status: "skipped",
      message:
        lock.message ?? "agent lock state unknown; estimate not refreshed",
    };
  }

  const scan = deps.scan ?? defaultScan;
  const aggregate = deps.aggregate ?? defaultAggregate;
  const budget = deps.budgetMs ?? CLEANER_BUDGET_MS;
  const perVolume: Record<string, number> = {};
  let partial = false;

  for (const id of include) {
    try {
      const out = await race(
        scan(id).then(async (results) => aggregate(results)),
        budget,
      );
      if (out === TIMED_OUT) {
        partial = true;
        continue;
      }
      for (const [vol, bytes] of Object.entries(out)) {
        perVolume[vol] = (perVolume[vol] ?? 0) + bytes;
      }
    } catch {
      partial = true;
    }
  }

  const now = deps.now();
  const measuredAt = new Date(now).toISOString();
  const estimates: Record<string, Estimate> = {};
  for (const t of targets) {
    const bytes = t.volumes.reduce((sum, v) => sum + (perVolume[v] ?? 0), 0);
    estimates[t.id] = { bytes, measuredAt, partial };
  }
  return {
    status: "done",
    estimates,
    partial,
    ...(partial
      ? { scanBackoffUntil: new Date(now + SCAN_BACKOFF_MS).toISOString() }
      : {}),
  };
}

function ago(iso: string, now: number): string {
  const ms = ageMs(iso, now) ?? 0;
  const h = Math.floor(ms / 3600_000);
  if (h < 1) return "under 1 h ago";
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

function gb(bytes: number): string {
  return `${Math.round(bytes / 1e9)} GB`;
}

/** The estimate clause of a notification: fixed templates, never dropped for age (§4.3). */
export function estimateClause(est: Estimate | undefined, now: number): string {
  if (!est) return "Run `squeaky watch check` to measure what can be cleared.";
  if (est.bytes < NOTHING_SAFE_BYTES) {
    // A partial scan cannot claim "nothing": it only saw part of the cleaners.
    return est.partial
      ? "The last scan was partial; run `squeaky watch check` to measure again."
      : "Nothing safe to free automatically; large items need a manual look.";
  }
  const when = ago(est.measuredAt, now);
  return est.partial
    ? `At least ${gb(est.bytes)} can be cleared (partial scan, measured ${when}).`
    : `About ${gb(est.bytes)} can be cleared (measured ${when}).`;
}
