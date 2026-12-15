import { describe, expect, it, vi } from "vitest";
import {
  CLEANER_BUDGET_MS,
  scanEstimates,
  volumeLabelFor,
  type EstimateDeps,
} from "../../watch/estimate";
import type { ScanTarget } from "../../watch/check";
import type { ClearResult } from "../../types";

// Staleness, backoff and the notification clause are check.ts's (covered in check.test.ts).
const GB = 1024 ** 3;
const DATA = "/System/Volumes/Data";
const result = (name: string): ClearResult => ({
  name,
  success: true,
  clearedPaths: [],
});
const target = (
  uuid: string,
  mount: string,
  excludeCleaners: string[] = [],
): ScanTarget => ({ uuid, mount, containerRef: null, excludeCleaners });

function deps(over: Partial<EstimateDeps> = {}): EstimateDeps {
  return {
    peekAgentLock: async () => ({ state: "free", message: "not busy" }),
    scan: async (id) => [result(id)],
    // every cleaner: 2 GiB internal, 5 GiB on BOLT (tmp has nothing on BOLT)
    aggregate: async (r) => ({
      "/": 2 * GB,
      "/Volumes/BOLT": r[0].name === "tmp" ? 0 : 5 * GB,
    }),
    ...over,
  };
}

describe("scanEstimates", () => {
  it("counts only bytes on each target's own drive", async () => {
    const out = await scanEstimates(
      [target("int", DATA), target("bolt", "/Volumes/BOLT")],
      deps(),
    );
    // 7 allowlisted cleaners
    expect(out.int).toEqual({ bytes: 14 * GB, partial: false });
    expect(out.bolt).toEqual({ bytes: 30 * GB, partial: false });
  });

  it("drops a target's excluded cleaners and scans each cleaner once", async () => {
    const scan = vi.fn(async (id: string) => [result(id)]);
    const out = await scanEstimates(
      [
        target("int", DATA, ["app-caches", "tmp"]),
        target("bolt", "/Volumes/BOLT", ["tmp"]),
      ],
      deps({ scan }),
    );
    expect(out.int).toEqual({ bytes: 10 * GB, partial: false });
    expect(scan).toHaveBeenCalledTimes(6); // tmp excluded by both
  });

  it("marks a cleaner over budget as partial for the targets that use it", async () => {
    const scan = vi.fn((id: string) =>
      id === "jetbrains"
        ? new Promise<ClearResult[]>(() => {})
        : Promise.resolve([result(id)]),
    );
    const out = await scanEstimates(
      [target("int", DATA), target("other", DATA, ["jetbrains"])],
      deps({ scan, budgetMs: 20 }),
    );
    expect(out.int).toEqual({ bytes: 12 * GB, partial: true });
    expect(out.other).toEqual({ bytes: 12 * GB, partial: false });
    expect(CLEANER_BUDGET_MS).toBe(60_000);
  });

  it("treats a throwing cleaner as partial", async () => {
    const scan = async (id: string) => {
      if (id === "tmp") throw new Error("boom");
      return [result(id)];
    };
    const out = await scanEstimates([target("int", DATA)], deps({ scan }));
    expect(out.int).toMatchObject({ partial: true });
  });

  it.each([
    [{ state: "busy", message: "agent busy: running" }],
    [{ state: "unknown", message: "lock unreadable" }],
  ] as const)("skips every target when the lock is %j", async (lock) => {
    const scan = vi.fn(async () => []);
    const out = await scanEstimates(
      [target("int", DATA), target("bolt", "/Volumes/BOLT")],
      deps({
        peekAgentLock: async () =>
          lock as unknown as Awaited<ReturnType<EstimateDeps["peekAgentLock"]>>,
        scan,
      }),
    );
    expect(out).toEqual({
      int: { skipped: lock.message },
      bolt: { skipped: lock.message },
    });
    expect(scan).not.toHaveBeenCalled();
  });

  it("maps the Data volume to / and an external mount to its /Volumes label", () => {
    expect(volumeLabelFor(DATA)).toBe("/");
    expect(volumeLabelFor("/Volumes/BOLT")).toBe("/Volumes/BOLT");
  });
});
