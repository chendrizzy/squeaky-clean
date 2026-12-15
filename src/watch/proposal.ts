// Frozen plan builder (plan §5). Foreground only: `watch review` and `squeaky free`. Never imported by check.ts.
import { promises as fsp } from "fs";
import type { CacheCategory, CleanerModule } from "../types";
import { effectiveSafety } from "../safety";
import {
  computeVolumeBreakdown,
  resolveVolume,
  type VolumeResolver,
} from "../utils/volumes";
import { newRunId } from "../ub/lock";
import { watchCleanersFor, type WatchVolumeConfig } from "./config";
import { CLEANER_BUDGET_MS, race, TIMED_OUT, volumeLabelFor } from "./estimate";
import { classify, isMatched } from "./policy";
import {
  itemKey,
  PLAN_TTL_MS,
  type Plan,
  type PlanDrive,
  type PlanItem,
  type PlanPath,
} from "./types";

const GiB = 1024 ** 3;

export interface ProposalDeps {
  getCleaner(id: string): CleanerModule | undefined;
  lstat(p: string): Promise<{ dev: number; isSymbolicLink(): boolean }>;
  realpath(p: string): Promise<string>;
  resolveVolume: VolumeResolver;
  now(): number;
  budgetMs?: number;
  newRunId?: () => string;
}

/** Production deps; `getCleaner` stays the caller's (lazy cacheManager import keeps this module light). */
export function proposalDeps(
  getCleaner: ProposalDeps["getCleaner"],
): ProposalDeps {
  return {
    getCleaner,
    lstat: (p) => fsp.lstat(p),
    realpath: (p) => fsp.realpath(p),
    resolveVolume,
    now: Date.now,
  };
}

/** Cleaners a plan scans: the drive's watch cleaners minus jetbrains (its items are excluded anyway, §2). */
export function planCleanersFor(
  v: Pick<WatchVolumeConfig, "excludeCleaners">,
): string[] {
  return watchCleanersFor(v).filter((id) => id !== "jetbrains");
}

/** One category → a plan item, or null when it is excluded or has nothing on this drive. */
export async function toItem(
  cleanerId: string,
  cat: CacheCategory,
  drive: PlanDrive,
  deps: ProposalDeps,
): Promise<PlanItem | null> {
  const group = classify(cleanerId, cat);
  if (group === "excluded") return null;
  const breakdown = await computeVolumeBreakdown(
    [{ paths: cat.paths, size: cat.size ?? 0 }],
    deps.resolveVolume,
  );
  const bytesOnVolume = breakdown[volumeLabelFor(drive.mount)] ?? 0;
  if (bytesOnVolume <= 0) return null;
  const paths: PlanPath[] = [];
  for (const p of cat.paths) {
    try {
      const link = (await deps.lstat(p)).isSymbolicLink();
      const real = await deps.realpath(p);
      const dev = (await deps.lstat(real)).dev;
      if (dev === drive.stDev) paths.push({ path: p, real, dev, link });
    } catch {
      // gone or unreadable: not offered
    }
  }
  if (paths.length === 0) return null;
  paths.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    key: itemKey(cleanerId, cat.id),
    cleanerId,
    categoryId: cat.id,
    name: cat.name,
    tier: effectiveSafety(cat),
    matched: isMatched(cleanerId, cat),
    group,
    held: cat.held === true,
    paths,
    sizeBytes: cat.size ?? 0,
    bytesOnVolume,
  };
}

export interface CleanerScan {
  items: PlanItem[];
  excluded: number;
  /** the scan timed out or threw: no items from this cleaner */
  partial: boolean;
}

/** Scans one cleaner and builds its items; every `(cleanerId, categoryId)` that occurs twice is dropped (all copies). */
export async function scanCleaner(
  cleanerId: string,
  drive: PlanDrive,
  deps: ProposalDeps,
): Promise<CleanerScan> {
  const cleaner = deps.getCleaner(cleanerId);
  if (!cleaner?.getCacheCategories)
    return { items: [], excluded: 1, partial: false };
  let cats: CacheCategory[];
  try {
    const r = await race(
      cleaner.getCacheCategories(),
      deps.budgetMs ?? CLEANER_BUDGET_MS,
    );
    if (r === TIMED_OUT) return { items: [], excluded: 0, partial: true };
    cats = r;
  } catch {
    return { items: [], excluded: 0, partial: true };
  }
  const counts = new Map<string, number>();
  for (const c of cats) counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
  const items: PlanItem[] = [];
  let excluded = 0;
  for (const c of cats) {
    if (counts.get(c.id)! > 1) {
      excluded++;
      continue;
    }
    const item = await toItem(cleanerId, c, drive, deps);
    if (item) items.push(item);
    else excluded++;
  }
  assertUniqueKeys(items);
  return { items, excluded, partial: false };
}

export function assertUniqueKeys(items: PlanItem[]): void {
  const seen = new Set<string>();
  for (const i of items) {
    if (seen.has(i.key)) throw new Error(`duplicate plan key ${i.key}`);
    seen.add(i.key);
  }
}

const countable = (i: PlanItem, g: PlanItem["group"]) =>
  i.group === g && !i.held ? i.bytesOnVolume : 0;

/** Scans the drive's plan cleaners one at a time and freezes the result. Never writes anything. */
export async function buildPlan(
  drive: PlanDrive,
  volume: Pick<WatchVolumeConfig, "excludeCleaners">,
  safetyHash: string,
  deps: ProposalDeps,
): Promise<Plan> {
  const items: PlanItem[] = [];
  let excludedCount = 0;
  let partial = false;
  for (const id of planCleanersFor(volume)) {
    const s = await scanCleaner(id, drive, deps);
    items.push(...s.items);
    excludedCount += s.excluded;
    partial ||= s.partial;
  }
  assertUniqueKeys(items);
  const now = deps.now();
  return {
    planId: (deps.newRunId ?? newRunId)(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
    drive,
    safetyHash,
    partial,
    items,
    excludedCount,
    readyBytes: items.reduce((s, i) => s + countable(i, "ready"), 0),
    needsLookBytes: items.reduce((s, i) => s + countable(i, "needs-look"), 0),
    deferredUntil: null,
    deferredBy: null,
    cliDefersInARow: 0,
    lastNeed: null,
  };
}

/** No queue entry below this (plan §5): `readyBytes + needsLookBytes < minUsefulGiB`. */
export function isUseful(plan: Plan, minUsefulGiB: number): boolean {
  return plan.readyBytes + plan.needsLookBytes >= minUsefulGiB * GiB;
}

const pathSig = (i: PlanItem) =>
  i.paths
    .map((p) => `${p.real}\u0000${p.dev}\u0000${p.link}`)
    .sort()
    .join("\u0001");

export interface Revalidation {
  /** frozen items still identical (key, tier, matched, held, path set); sizes may differ */
  kept: PlanItem[];
  /** keys of frozen items that changed or vanished: not run */
  changed: string[];
}

/**
 * Rebuilds one cleaner's items with the same code and keeps a frozen item only when a fresh item has the
 * same key, tier, matched, held and set of (real, dev, link) paths. New fresh items are not offered.
 * A scan that fails or times out keeps nothing.
 */
export async function revalidate(
  frozen: PlanItem[],
  cleanerId: string,
  deps: ProposalDeps & { drive: PlanDrive },
): Promise<Revalidation> {
  const mine = frozen.filter((i) => i.cleanerId === cleanerId);
  const fresh = await scanCleaner(cleanerId, deps.drive, deps);
  const byKey = new Map(fresh.items.map((i) => [i.key, i]));
  const kept: PlanItem[] = [];
  const changed: string[] = [];
  for (const f of mine) {
    const n = byKey.get(f.key);
    if (
      n &&
      n.tier === f.tier &&
      n.matched === f.matched &&
      n.held === f.held &&
      pathSig(n) === pathSig(f)
    )
      kept.push(f);
    else changed.push(f.key);
  }
  return { kept, changed };
}
