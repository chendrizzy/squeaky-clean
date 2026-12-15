import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { vol } from "memfs";
import { freeCommand, parseNeed, type FreeDeps } from "../../commands/free";
import { watchPaths } from "../../watch/home";
import type { Plan, PlanItem } from "../../watch/types";
import type { SafetyTier, UserConfig } from "../../types";
import { GiB, fakeWorld } from "../watch/fakes";

// memfs backs fs; the scan (buildPlan), the agent-lock peek and queue.lock are fakes. free never deletes.
const NOW = new Date(2026, 11, 15, 12, 0).getTime();
const paths = watchPaths("/wh");
const realFs = await vi.importActual<typeof import("fs")>("fs");

const world = () =>
  fakeWorld([
    {
      mount: "/Volumes/CHENDRIX",
      dev: 20,
      uuid: "CHX",
      total: 2000 * GiB,
      free: 30 * GiB,
    },
  ]);

const cfg = (level = 2, minUsefulGiB = 1) =>
  ({
    diskWatch: {
      enabled: true,
      defaults: { minUsefulGiB },
      volumes: [{ id: "CHX", label: "CHENDRIX", thresholdGiB: 50, level }],
    },
  }) as unknown as UserConfig;

function item(id: string, tier: SafetyTier, gib: number): PlanItem {
  const p = `/Volumes/CHENDRIX/projects/${id}`;
  return {
    key: `app-caches\u0000${id}`,
    cleanerId: "app-caches",
    categoryId: id,
    name: id,
    tier,
    matched: true,
    group: tier === "safe" ? "ready" : "needs-look",
    held: false,
    paths: [{ path: p, real: p, dev: 20, link: false }],
    sizeBytes: gib * GiB,
    bytesOnVolume: gib * GiB,
  };
}

function plan(readyGiB = 40, lookGiB = 50): Plan {
  const items = [
    item("cat-secret-ready-id", "safe", readyGiB),
    item("cat-secret-look-id", "caution", lookGiB),
  ];
  return {
    planId: "planfree-1-0",
    createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 24 * 3600_000).toISOString(),
    drive: {
      uuid: "CHX",
      volumeName: "CHENDRIX",
      mount: "/Volumes/CHENDRIX",
      mountRealpath: "/Volumes/CHENDRIX",
      stDev: 20,
      containerRef: null,
    },
    safetyHash: "h".repeat(64),
    partial: false,
    items,
    excludedCount: 0,
    readyBytes: readyGiB * GiB,
    needsLookBytes: lookGiB * GiB,
    deferredUntil: null,
    deferredBy: null,
    cliDefersInARow: 0,
    lastNeed: null,
  };
}

function setup(over: Partial<FreeDeps> = {}) {
  const lines: string[] = [];
  const w = world();
  const d: Partial<FreeDeps> = {
    platform: "darwin",
    now: () => NOW,
    isTTY: false,
    cwd: () => "/Volumes/CHENDRIX/projects/app",
    realpath: async (p) => p,
    paths,
    volumes: {
      ...w.deps,
      lstat: async (p) =>
        p.startsWith("/Volumes/CHENDRIX/")
          ? { dev: 20, isSymbolicLink: () => false }
          : w.deps.lstat(p),
    },
    loadConfig: () => cfg(),
    buildPlan: vi.fn(async () => plan()),
    peekAgent: async () => ({ state: "free" as const, message: "" }),
    queueAcquire: vi.fn(async () => ({ runId: "q", release: async () => {} })),
    markIncomplete: vi.fn(async () => []),
    out: (l) => void lines.push(l),
    ...over,
  };
  const json = () => JSON.parse(lines.join("\n"));
  return { d, lines, json };
}

const queue = () => JSON.parse(fs.readFileSync(paths.queue, "utf8"));
beforeEach(() => vol.reset());

describe("squeaky free", () => {
  it("parses binary sizes with or without the i", () => {
    expect(parseNeed("20GiB")).toBe(20 * GiB);
    expect(parseNeed("20GB")).toBe(20 * GiB);
    expect(parseNeed("1TiB")).toBe(1024 * GiB);
    expect(parseNeed("lots")).toBeUndefined();
  });

  it("exit 0 when the drive already has enough", async () => {
    const t = setup();
    expect(await freeCommand({ need: "10GiB", json: true }, t.d)).toBe(0);
    expect(t.json()).toEqual({
      status: "enough",
      free: 30 * GiB,
      need: 10 * GiB,
    });
    expect(t.d.buildPlan).not.toHaveBeenCalled();
  });

  it("exit 2 pending-approval: queues one plan with lastNeed; a second run reuses it without a rescan", async () => {
    const t = setup();
    expect(await freeCommand({ need: "100GiB", json: true }, t.d)).toBe(2);
    expect(t.json()).toMatchObject({
      status: "pending-approval",
      id: "planfree-1-0",
      canFree: 40 * GiB,
      needsLook: 50 * GiB,
      shortfall: 70 * GiB,
      review: "squeaky watch review",
    });
    expect(queue().plans).toHaveLength(1);
    expect(queue().plans[0].lastNeed).toEqual({
      bytes: 100 * GiB,
      at: new Date(NOW).toISOString(),
    });
    expect(t.d.markIncomplete).toHaveBeenCalled();
    t.lines.length = 0;
    expect(await freeCommand({ need: "100GiB", json: true }, t.d)).toBe(2);
    expect(t.d.buildPlan).toHaveBeenCalledTimes(1);
    expect(queue().plans).toHaveLength(1);
  });

  it.each([true, false])(
    "without a TTY (json=%s): no path, no ~ and no category id in the output",
    async (json) => {
      const t = setup();
      await freeCommand({ need: "100GiB", json }, t.d);
      const out = t.lines.join("\n");
      expect(out).not.toMatch(/[/~]/);
      expect(out).not.toContain("cat-secret");
      expect(out).toContain("app-caches");
    },
  );

  it("with a TTY the text output may name paths", async () => {
    const t = setup({ isTTY: true });
    await freeCommand({ need: "100GiB" }, t.d);
    expect(t.lines.join("\n")).toContain("/Volumes/CHENDRIX/projects");
  });

  it("--json prints only JSON", async () => {
    for (const need of ["10GiB", "100GiB", "5TiB", "nope"]) {
      const t = setup();
      await freeCommand({ need, json: true }, t.d);
      expect(() => t.json()).not.toThrow();
    }
  });

  it("a deferred plan → exit 2 deferred, no rescan", async () => {
    fs.mkdirSync("/wh/stamps", { recursive: true, mode: 0o700 });
    const until = new Date(NOW + 3600_000).toISOString();
    fs.writeFileSync(
      paths.queue,
      JSON.stringify({
        version: 1,
        plans: [{ ...plan(), deferredUntil: until, deferredBy: "tty" }],
      }),
    );
    const t = setup();
    expect(await freeCommand({ need: "100GiB", json: true }, t.d)).toBe(2);
    expect(t.json()).toEqual({
      status: "deferred",
      id: "planfree-1-0",
      deferredUntil: until,
    });
    expect(t.d.buildPlan).not.toHaveBeenCalled();
  });

  it.each([
    ["cannot-free", { need: "5TiB" }, {}, false],
    [
      "below-minimum",
      { need: "100GiB" },
      { loadConfig: () => cfg(2, 500) },
      false,
    ],
    ["level-1", { need: "100GiB" }, { loadConfig: () => cfg(1) }, false],
    [
      "not-watched",
      { need: "100GiB" },
      {
        loadConfig: () =>
          ({
            diskWatch: {
              enabled: true,
              volumes: [{ id: "OTHER", thresholdGiB: 50, level: 2 }],
            },
          }) as unknown as UserConfig,
      },
      false,
    ],
    [
      "queue-busy",
      { need: "100GiB" },
      { queueAcquire: async () => null },
      true,
    ],
    [
      "agent-busy",
      { need: "100GiB" },
      {
        peekAgent: async () => ({
          state: "unknown" as const,
          message: "?",
        }),
      },
      true,
    ],
    [
      "scan-timeout",
      { need: "100GiB", timeout: "0.05" },
      { buildPlan: () => new Promise<Plan>(() => undefined) },
      true,
    ],
  ] as const)(
    "exit 3 %s with its retry flag",
    async (reason, opts, over, retry) => {
      const t = setup(over as Partial<FreeDeps>);
      expect(await freeCommand({ ...opts, json: true }, t.d)).toBe(3);
      expect(t.json()).toEqual({ status: "cannot-free", reason, retry });
      if (reason === "below-minimum")
        expect(fs.existsSync(paths.queue)).toBe(false);
    },
  );

  it("exit 1 for a bad --need, an invalid config and off macOS", async () => {
    expect(await freeCommand({ need: "x", json: true }, setup().d)).toBe(1);
    expect(
      await freeCommand(
        { need: "1TiB", json: true },
        setup({
          loadConfig: () =>
            ({ diskWatch: { volumes: "x" } }) as unknown as UserConfig,
        }).d,
      ),
    ).toBe(1);
    const t = setup({ platform: "linux" });
    expect(await freeCommand({ need: "1TiB", json: true }, t.d)).toBe(1);
    expect(t.json().error).toMatch(/unsupported/);
  });

  it("a bare number is refused: --need needs a unit", async () => {
    expect(parseNeed("20")).toBeUndefined();
    const t = setup();
    expect(await freeCommand({ need: "20", json: true }, t.d)).toBe(1);
    expect(t.json().error).toMatch(/--need expects a size like 20GiB/);
  });

  it("without a TTY an unexpected error prints no path", async () => {
    const t = setup({
      buildPlan: async () => {
        throw Object.assign(
          new Error(
            "EACCES: permission denied, scandir '/Users/x/.cache/secret'",
          ),
          { code: "EACCES" },
        );
      },
    });
    expect(await freeCommand({ need: "100GiB", json: true }, t.d)).toBe(1);
    expect(t.lines.join("\n")).not.toMatch(/\/Users|secret/);
    expect(t.json().error).toMatch(/EACCES/);
  });

  it("a plan queued for the drive during the scan is kept, not replaced", async () => {
    const until = new Date(NOW + 3600_000).toISOString();
    const existing = {
      ...plan(),
      planId: "deferred-1-0",
      deferredUntil: until,
      deferredBy: "tty" as const,
    };
    const t = setup({
      buildPlan: vi.fn(async () => {
        fs.mkdirSync("/wh/stamps", { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          paths.queue,
          JSON.stringify({ version: 1, plans: [existing] }),
        );
        return plan();
      }),
    });
    expect(await freeCommand({ need: "100GiB", json: true }, t.d)).toBe(2);
    expect(queue().plans).toEqual([existing]);
    expect(t.json()).toEqual({
      status: "deferred",
      id: "deferred-1-0",
      deferredUntil: until,
    });
  });

  it("never imports the tty, the executor or the notifier", () => {
    const src = realFs.readFileSync(
      path.resolve(__dirname, "../../commands/free.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/watch\/(tty|execute|notify)"/);
    expect(src).not.toMatch(/openTty|postNotification|executePlan/);
  });
});
