// Foreground-only "how much can be cleared" scan for squeaky watch (P3 plan §4.3).
// Never imported by a background tick: the CLI reaches it through a lazy import().
// Staleness (24 h), backoff (1 h) and the notification clause live only in check.ts.
import type { ClearResult } from "../types";
import { volumeOf } from "../utils/volumes";
import { watchCleanersFor } from "./config";
import { DATA_VOLUME, peekAgentLock, type LockPeek } from "./home";
import type { ScanResult, ScanTarget } from "./check";

export const CLEANER_BUDGET_MS = 60_000;

/** One cleaner's dry run: its results, as `clean --dry-run` would see them. */
export type ScanFn = (cleanerId: string) => Promise<ClearResult[]>;
/** Bytes per volumeOf() label ("/" = internal). */
export type Aggregate = (
  results: ClearResult[],
) => Promise<Record<string, number>>;

export interface EstimateDeps {
  peekAgentLock: () => Promise<LockPeek>;
  scan?: ScanFn;
  aggregate?: Aggregate;
  budgetMs?: number;
}

/** The volumeOf() label whose bytes sit on this mount: the Data volume is "/". */
export function volumeLabelFor(mount: string): string {
  return mount === DATA_VOLUME ? "/" : volumeOf(mount);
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

export const TIMED_OUT = Symbol("timeout");

export function race<T>(
  p: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Dry-runs each cleaner any target needs (one at a time, each raced against the budget) and sums,
 * per target, the bytes of its own cleaners that sit on its drive. A cleaner that times out or
 * throws marks the targets that use it partial. A busy or unknown agent lock skips every target.
 * shortcut: a timed-out dry run is ignored, not cancelled; upgrade when a cleaner takes an AbortSignal.
 */
export async function scanEstimates(
  targets: ScanTarget[],
  deps: EstimateDeps = { peekAgentLock },
): Promise<Record<string, ScanResult>> {
  const out: Record<string, ScanResult> = {};
  const lock = await deps.peekAgentLock();
  if (lock.state !== "free") {
    for (const t of targets) out[t.uuid] = { skipped: lock.message };
    return out;
  }
  const scan = deps.scan ?? defaultScan;
  const aggregate = deps.aggregate ?? defaultAggregate;
  const budget = deps.budgetMs ?? CLEANER_BUDGET_MS;
  const wanted = new Map(targets.map((t) => [t.uuid, watchCleanersFor(t)]));
  const ids = [...new Set([...wanted.values()].flat())];

  // per cleaner: bytes by volume label, or null when it timed out or failed
  const byCleaner = new Map<string, Record<string, number> | null>();
  for (const id of ids) {
    try {
      const r = await race(scan(id).then(aggregate), budget);
      byCleaner.set(id, r === TIMED_OUT ? null : r);
    } catch {
      byCleaner.set(id, null);
    }
  }
  for (const t of targets) {
    const vol = volumeLabelFor(t.mount);
    let bytes = 0;
    let partial = false;
    for (const id of wanted.get(t.uuid) ?? []) {
      const r = byCleaner.get(id);
      if (!r) partial = true;
      else bytes += r[vol] ?? 0;
    }
    out[t.uuid] = { bytes, partial };
  }
  return out;
}
