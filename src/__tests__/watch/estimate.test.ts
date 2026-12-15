import { describe, expect, it, vi } from "vitest";
import {
  CLEANER_BUDGET_MS,
  ESTIMATE_MAX_AGE_MS,
  SCAN_BACKOFF_MS,
  estimateClause,
  needsRefresh,
  refreshEstimates,
  type Estimate,
  type EstimateDeps,
} from "../../watch/estimate";
import type { ClearResult } from "../../types";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const GB = 1024 ** 3;
const result = (name: string): ClearResult => ({
  name,
  success: true,
  clearedPaths: [],
});

function deps(over: Partial<EstimateDeps> = {}): EstimateDeps {
  return {
    now: () => NOW,
    peekAgentLock: async () => ({ state: "free" }),
    scan: async (id) => [result(id)],
    aggregate: async (r) => ({
      "/": 2 * GB,
      "/Volumes/BOLT": r[0].name === "tmp" ? 0 : 5 * GB,
    }),
    ...over,
  };
}

describe("refreshEstimates", () => {
  it("counts only bytes on the low drive's volumes", async () => {
    const out = await refreshEstimates(
      ["app-caches", "tmp"],
      [{ id: "int", volumes: ["/"] }],
      deps(),
    );
    expect(out.status).toBe("done");
    if (out.status !== "done") return;
    expect(out.estimates.int.bytes).toBe(4 * GB); // 2 GiB x 2 cleaners; BOLT bytes ignored
    expect(out.estimates.int.partial).toBe(false);
    expect(out.scanBackoffUntil).toBeUndefined();
  });

  it("marks a cleaner that exceeds the budget as partial and sets a 1 h backoff", async () => {
    const scan = vi.fn((id: string) =>
      id === "slow"
        ? new Promise<ClearResult[]>(() => {})
        : Promise.resolve([result(id)]),
    );
    const out = await refreshEstimates(
      ["slow", "tmp"],
      [{ id: "int", volumes: ["/"] }],
      deps({ scan, budgetMs: 20 }),
    );
    if (out.status !== "done") throw new Error("expected done");
    expect(out.partial).toBe(true);
    expect(out.estimates.int).toMatchObject({ bytes: 2 * GB, partial: true });
    expect(out.scanBackoffUntil).toBe(
      new Date(NOW + SCAN_BACKOFF_MS).toISOString(),
    );
    expect(CLEANER_BUDGET_MS).toBe(60_000);
  });

  it("treats a throwing cleaner as partial", async () => {
    const scan = async (id: string) => {
      if (id === "bad") throw new Error("boom");
      return [result(id)];
    };
    const out = await refreshEstimates(
      ["bad", "tmp"],
      [{ id: "int", volumes: ["/"] }],
      deps({ scan }),
    );
    expect(out).toMatchObject({ status: "done", partial: true });
  });

  it.each([
    [{ state: "busy" } as const, /agent busy/],
    [
      { state: "unknown", message: "lock unreadable" } as const,
      /lock unreadable/,
    ],
  ])("skips with a message when the lock is %j", async (lock, msg) => {
    const scan = vi.fn(async () => []);
    const out = await refreshEstimates(
      ["tmp"],
      [{ id: "int", volumes: ["/"] }],
      deps({ peekAgentLock: async () => lock, scan }),
    );
    expect(out.status).toBe("skipped");
    if (out.status === "skipped") expect(out.message).toMatch(msg);
    expect(scan).not.toHaveBeenCalled();
  });
});

describe("needsRefresh", () => {
  const est = (ageH: number): Estimate => ({
    bytes: 1,
    measuredAt: new Date(NOW - ageH * 3600_000).toISOString(),
    partial: false,
  });

  it("refreshes when absent or older than 24 h, not when fresh", () => {
    expect(needsRefresh(undefined, undefined, NOW)).toBe(true);
    expect(needsRefresh(est(25), undefined, NOW)).toBe(true);
    expect(needsRefresh(est(23), undefined, NOW)).toBe(false);
    expect(ESTIMATE_MAX_AGE_MS).toBe(24 * 3600_000);
  });

  it("honours the 1 h backoff, but ignores one set by a clock that went back", () => {
    const soon = new Date(NOW + 30 * 60_000).toISOString();
    expect(needsRefresh(est(48), soon, NOW)).toBe(false);
    const absurd = new Date(NOW + 10 * 24 * 3600_000).toISOString();
    expect(needsRefresh(est(48), absurd, NOW)).toBe(true);
    expect(needsRefresh(est(48), new Date(NOW - 1000).toISOString(), NOW)).toBe(
      true,
    );
  });

  it("treats a future measuredAt as never measured", () => {
    expect(needsRefresh(est(-5), undefined, NOW)).toBe(true);
  });
});

describe("estimateClause", () => {
  const at = (bytes: number, partial = false, ageH = 72): Estimate => ({
    bytes,
    partial,
    measuredAt: new Date(NOW - ageH * 3600_000).toISOString(),
  });

  it("shows an old estimate with its age instead of dropping it", () => {
    expect(estimateClause(at(9e9), NOW)).toBe(
      "About 9 GB can be cleared (measured 3 days ago).",
    );
  });
  it("labels a partial estimate as a lower bound", () => {
    expect(estimateClause(at(2e9, true, 5), NOW)).toBe(
      "At least 2 GB can be cleared (partial scan, measured 5 h ago).",
    );
  });
  it("says nothing safe under 1 GiB, and never claims it from a partial scan", () => {
    expect(estimateClause(at(5e8), NOW)).toMatch(/^Nothing safe/);
    expect(estimateClause(at(5e8, true), NOW)).toMatch(/partial/);
  });
  it("prompts a measurement when there is none", () => {
    expect(estimateClause(undefined, NOW)).toMatch(/squeaky watch check/);
  });
});
