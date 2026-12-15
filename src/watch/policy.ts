// Watch policy (plan §6): which categories a level-2 plan may offer, and the safety hash. Pure, no fs.
import { createHash } from "crypto";
import type {
  CacheCategory,
  CacheSelectionCriteria,
  UserConfig,
} from "../types";
import { effectiveSafety } from "../safety";
import {
  WATCH_ALLOWLIST,
  WATCH_NEVER_INCLUDE,
  type DiskWatchConfig,
} from "./config";
import type { Classification } from "./types";

/** Cleaners whose categories carry no `matched` flag but whose tier is fixed by the cleaner itself. */
export const FIXED_TIER_CLEANERS = ["tmp", "go-build", "node-gyp"] as const;
export const READY_TIERS = ["safe", "probably-safe"] as const;

/** The only builder of unattended criteria. No parameter for caution, manual or unmatched. P5 adds the level parameter. */
export function buildUnattendedCriteria(): CacheSelectionCriteria {
  return { safetyTiers: [...READY_TIERS], allowManualIds: [] };
}

/** `matched === true`, or no `matched` at all only for the fixed-tier cleaners. */
export function isMatched(cleanerId: string, cat: CacheCategory): boolean {
  if (cat.matched === true) return true;
  return (
    cat.matched === undefined &&
    (FIXED_TIER_CLEANERS as readonly string[]).includes(cleanerId)
  );
}

export function classify(
  cleanerId: string,
  cat: CacheCategory,
): Classification {
  if (
    !(WATCH_ALLOWLIST as readonly string[]).includes(cleanerId) ||
    (WATCH_NEVER_INCLUDE as readonly string[]).includes(cleanerId)
  )
    return "excluded";
  if (!isMatched(cleanerId, cat)) return "excluded";
  const tier = effectiveSafety(cat);
  const ready = buildUnattendedCriteria().safetyTiers ?? [];
  if (ready.includes(tier)) return "ready";
  // caution and manual: listed, never pre-ticked (owner Q1 (a))
  return "needs-look";
}

/**
 * Keys sorted, no spaces. `sortArrays` also sorts array elements by their own canonical text
 * (the safety hash wants order-free sets; the audit chain keeps array order).
 */
export function canonicalJSON(v: unknown, sortArrays = false): string {
  if (v === undefined || v === null || typeof v !== "object")
    return JSON.stringify(v ?? null);
  if (Array.isArray(v)) {
    const parts = v.map((x) => canonicalJSON(x, sortArrays));
    if (sortArrays) parts.sort();
    return `[${parts.join(",")}]`;
  }
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJSON(o[k], sortArrays)}`)
    .join(",")}}`;
}

export const sha256 = (s: string | Buffer): string =>
  createHash("sha256").update(s).digest("hex");

/** Recorded in `approve` and `run-start` only (P5 reads it). */
export function safetyHash(user: UserConfig, dw: DiskWatchConfig): string {
  const toolSettings: Record<string, unknown> = {};
  for (const id of WATCH_ALLOWLIST)
    toolSettings[id] = user.toolSettings?.[id] ?? null;
  const excludes: Record<string, string[]> = {};
  for (const v of dw.volumes) excludes[v.id] = v.excludeCleaners;
  return sha256(
    canonicalJSON(
      {
        protectedPaths: user.protectedPaths ?? [],
        toolSettings,
        excludes,
        allowlist: WATCH_ALLOWLIST,
        never: WATCH_NEVER_INCLUDE,
        fixedTier: FIXED_TIER_CLEANERS,
      },
      true,
    ),
  );
}
