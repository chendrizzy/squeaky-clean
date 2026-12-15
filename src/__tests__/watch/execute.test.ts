import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { BaseCleaner } from "../../cleaners/BaseCleaner";
import { vol } from "memfs";
import { describe, expect, it } from "vitest";
import { effectiveSafety } from "../../safety";
import type { CacheCategory, CleanerModule, SafetyTier } from "../../types";
import { checkIdentity } from "../../watch/identity";
import {
  executePlan,
  type ApprovedItem,
  type ExecuteDeps,
} from "../../watch/execute";
import {
  itemKey,
  TEST_DELETE_ROOT_ENV,
  type AuditBody,
  type Plan,
  type PlanItem,
} from "../../watch/types";
import {
  fakeCategory,
  fakePathFs,
  plist,
  RecordingCleaner,
  useTempRoot,
  type FakeNode,
} from "./fakes";

const MOUNT = "/Volumes/T";
const DEV = 7;
const UUID = "U-1";

/** A cleaner category with an explicit tier. */
const cat = (id: string, paths: string[], safety: SafetyTier = "safe") =>
  fakeCategory({ id, paths, safety, matched: true });

/** Frozen plan item matching a RecordingCleaner category (real === path, on DEV). */
function itemOf(
  cleanerId: string,
  c: CacheCategory,
  extra: Partial<PlanItem> = {},
): PlanItem {
  const tier = effectiveSafety(c);
  return {
    key: itemKey(cleanerId, c.id),
    cleanerId,
    categoryId: c.id,
    name: c.name,
    tier,
    matched: true,
    group: tier === "safe" || tier === "probably-safe" ? "ready" : "needs-look",
    held: false,
    paths: [...c.paths]
      .sort()
      .map((p) => ({ path: p, real: p, dev: DEV, link: false })),
    sizeBytes: 100,
    bytesOnVolume: 100,
    ...extra,
  };
}

function planOf(items: PlanItem[], drive: Partial<Plan["drive"]> = {}): Plan {
  return {
    planId: "plan-1",
    createdAt: "2026-12-15T00:00:00.000Z",
    expiresAt: "2026-12-16T00:00:00.000Z",
    drive: {
      uuid: UUID,
      volumeName: "T",
      mount: MOUNT,
      mountRealpath: MOUNT,
      stDev: DEV,
      containerRef: null,
      ...drive,
    },
    safetyHash: "h".repeat(64),
    partial: false,
    items,
    excludedCount: 0,
    readyBytes: 0,
    needsLookBytes: 0,
    deferredUntil: null,
    deferredBy: null,
    cliDefersInARow: 0,
    lastNeed: null,
  };
}

const approve = (items: PlanItem[]): ApprovedItem[] =>
  items.map((i) => ({ key: i.key, expectedTier: i.tier }));

/** Revalidation by rescanning the fake cleaner: same id, tier and path set → fresh item. */
function rescan(cleaners: Record<string, RecordingCleaner>) {
  return async (frozen: PlanItem[], cleanerId: string) => {
    const cats = await cleaners[cleanerId].getCacheCategories();
    return frozen.flatMap((f) => {
      const c = cats.find((x) => x.id === f.categoryId);
      if (!c) return [];
      const same =
        [...c.paths].sort().join("\n") ===
        f.paths.map((p) => p.path).join("\n");
      return same && effectiveSafety(c) === f.tier
        ? [{ ...f, tier: effectiveSafety(c) }]
        : [];
    });
  };
}

function auditLog(failOn?: { type: AuditBody["type"]; times?: number }) {
  const entries: AuditBody[] = [];
  let fails = failOn?.times ?? Infinity;
  const audit = async (b: AuditBody) => {
    if (failOn && b.type === failOn.type && fails-- > 0)
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    entries.push(structuredClone(b));
  };
  const of = <T extends AuditBody["type"]>(t: T) =>
    entries.filter((e) => e.type === t) as Extract<AuditBody, { type: T }>[];
  return { entries, audit, of };
}

/**
 * Fake world: every plan path and the mount live in fakePathFs on DEV. readdir of a path a cleaner
 * cleared returns [] (unless listed in `stubborn`), so the per-path decision sees the delete.
 */
function world(
  cleaners: Record<string, RecordingCleaner>,
  paths: string[],
  opts: { uuid?: () => string; stubborn?: string[] } = {},
) {
  const nodes: Record<string, FakeNode> = {
    [MOUNT]: { dev: DEV },
  };
  for (const p of paths) nodes[p] = { dev: DEV, entries: ["f1", "f2"] };
  const pfs = fakePathFs(nodes);
  const log = auditLog();
  const signals = new EventEmitter();
  const calls = { diskutil: 0 };
  const cleared = () => Object.values(cleaners).flatMap((c) => c.cleared);
  const deps: Partial<ExecuteDeps> &
    Pick<ExecuteDeps, "audit" | "revalidate" | "removePlan"> = {
    getCleaner: (id) => cleaners[id] as CleanerModule | undefined,
    lstat: pfs.lstat,
    realpath: pfs.realpath,
    readdir: async (p) => {
      const r = await pfs.readdir(p);
      return cleared().includes(p) && !opts.stubborn?.includes(p) ? [] : r;
    },
    diskutilInfo: async () => {
      calls.diskutil++;
      return plist({
        VolumeName: "T",
        VolumeUUID: opts.uuid?.() ?? UUID,
        BusProtocol: "USB",
        WritableVolume: true,
        FilesystemType: "apfs",
      });
    },
    statfs: async () => ({ bavail: 1000, bsize: 4096 }),
    readPause: async () => null,
    audit: log.audit,
    now: () => Date.parse("2026-12-15T01:00:00Z"),
    revalidate: rescan(cleaners),
    errorSink: () => undefined,
    protectedPaths: () => [],
    removePlan: async () => undefined,
    signals,
    fsTimeoutMs: 20,
    diskutilTimeoutMs: 20,
  };
  return { nodes, pfs, log, deps, signals, calls };
}

describe("executePlan (plan §8)", () => {
  const tr = useTempRoot("squeaky-exec-");
  const P = (n: string) => `${tr.current.root}/${n}`;

  /** tmp (2 items, one with 2 paths) then go-build (1 item). */
  function twoBatches() {
    const tmp = new RecordingCleaner("tmp", [
      cat("t-a", [P("a1"), P("a2")]),
      cat("t-b", [P("b1")]),
    ]);
    const go = new RecordingCleaner("go-build", [cat("g-a", [P("g1")])]);
    const cleaners = { tmp, "go-build": go };
    const items = [
      itemOf("tmp", tmp.categories[0]),
      itemOf("tmp", tmp.categories[1]),
      itemOf("go-build", go.categories[0]),
    ];
    const w = world(cleaners, [P("a1"), P("a2"), P("b1"), P("g1")]);
    return { tmp, go, cleaners, items, plan: planOf(items), ...w };
  }

  it("executed == approved, item by item and path by path; clear() never called", async () => {
    const t = twoBatches();
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      t.deps,
    );
    expect(r.aborted).toBeUndefined();
    expect(r.executed).toEqual(t.items.map((i) => i.key));
    expect(r.changed).toEqual([]);
    expect(r.notReached).toEqual([]);
    expect(t.tmp.cleared).toEqual([P("a1"), P("a2"), P("b1")]);
    expect(t.go.cleared).toEqual([P("g1")]);
    expect(r.cleared.sort()).toEqual([P("a1"), P("a2"), P("b1"), P("g1")]);
    expect(t.tmp.clearCalls).toEqual([]);
    expect(t.go.clearCalls).toEqual([]);
    expect(t.log.entries.map((e) => e.type)).toEqual([
      "run-start",
      "batch-start",
      "batch-done",
      "batch-start",
      "batch-done",
      "run-end",
    ]);
    const end = t.log.of("run-end")[0];
    expect(end.executed).toEqual(t.items.map((i) => i.key));
    expect(t.log.of("batch-start").flatMap((b) => b.approvedPaths)).toEqual([
      P("a1"),
      P("a2"),
      P("b1"),
      P("g1"),
    ]);
  });

  it("a path the fresh scan adds to an approved id is not deleted", async () => {
    const t = twoBatches();
    const extra = P("a-new");
    t.nodes[extra] = { dev: DEV, entries: ["x"] };
    // scan 1 = revalidation, scan 2 = clearByCategory's own rescan (the race window)
    t.tmp.onScan = (n) => {
      if (n === 2) t.tmp.categories[0].paths.push(extra);
    };
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      t.deps,
    );
    expect(t.tmp.cleared).not.toContain(extra);
    expect(t.tmp.cleared).toEqual([P("a1"), P("a2"), P("b1")]);
    expect(t.log.of("batch-abort")).toEqual([]);
    expect(r.aborted).toBeUndefined();
  });

  it("run-start append fails → nothing deleted, nothing scanned", async () => {
    const t = twoBatches();
    const log = auditLog({ type: "run-start" });
    await expect(
      executePlan(
        t.plan,
        approve(t.items),
        { allowManualIds: [] },
        {
          ...t.deps,
          audit: log.audit,
        },
      ),
    ).rejects.toThrow(/ENOSPC/);
    expect(t.tmp.cleared).toEqual([]);
    expect(t.go.cleared).toEqual([]);
    expect(t.tmp.scans + t.go.scans).toBe(0);
    expect(t.signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("batch-start append fails → that batch does not run and the pass stops", async () => {
    const t = twoBatches();
    const log = auditLog({ type: "batch-start" });
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      {
        ...t.deps,
        audit: log.audit,
      },
    );
    expect(t.tmp.cleared).toEqual([]);
    expect(t.go.cleared).toEqual([]);
    expect(r.aborted).toMatch(/batch-start/);
    expect(r.notReached).toEqual(t.items.map((i) => i.key));
    expect(log.of("run-end")[0].aborted).toMatch(/batch-start/);
  });

  it("an active pause before batch 2 stops the pass", async () => {
    const t = twoBatches();
    let n = 0;
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      {
        ...t.deps,
        readPause: async () => (++n === 2 ? { until: null, by: "cli" } : null),
      },
    );
    expect(t.tmp.cleared.length).toBe(3);
    expect(t.go.cleared).toEqual([]);
    expect(r.aborted).toMatch(/paused/);
    expect(r.notReached).toEqual([t.items[2].key]);
  });

  it("SIGTERM in batch 1 → batch 1 audited, batch 2 not run, handlers removed", async () => {
    const t = twoBatches();
    t.tmp.onScan = (n) => {
      if (n === 2) t.signals.emit("SIGTERM");
    };
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      t.deps,
    );
    expect(t.log.of("batch-done").map((b) => b.cleanerId)).toEqual(["tmp"]);
    expect(t.go.cleared).toEqual([]);
    expect(t.go.scans).toBe(0);
    expect(r.aborted).toMatch(/signal/);
    expect(t.signals.listenerCount("SIGTERM")).toBe(0);
    expect(t.signals.listenerCount("SIGINT")).toBe(0);
  });

  it("tier changes between confirmation and batch 1 → item dropped as changed", async () => {
    const t = twoBatches();
    t.tmp.categories[0] = { ...t.tmp.categories[0], safety: "caution" };
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      t.deps,
    );
    expect(t.tmp.cleared).toEqual([P("b1")]);
    expect(r.changed).toEqual([t.items[0].key]);
    expect(t.log.of("batch-done")[0].changed).toEqual([t.items[0].key]);
    expect(r.executed).not.toContain(t.items[0].key);
  });

  it("a fresh tier different from the approved tier → item dropped", async () => {
    const t = twoBatches();
    const approved = approve(t.items);
    approved[2] = { ...approved[2], expectedTier: "probably-safe" };
    const r = await executePlan(
      t.plan,
      approved,
      { allowManualIds: [] },
      t.deps,
    );
    expect(t.go.cleared).toEqual([]);
    expect(r.changed).toEqual([t.items[2].key]);
  });

  it("symlink swapped after revalidation (parent now a link) → abort, nothing deleted", async () => {
    const t = twoBatches();
    const reval = t.deps.revalidate;
    t.nodes["/elsewhere/a1"] = { dev: DEV };
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      {
        ...t.deps,
        revalidate: async (f, id) => {
          const out = await reval(f, id);
          t.nodes[P("a1")] = { dev: DEV, real: "/elsewhere/a1" }; // not a link itself
          return out;
        },
      },
    );
    expect(r.aborted).toMatch(/changed since revalidation/);
    expect(t.tmp.cleared).toEqual([]);
    expect(t.go.cleared).toEqual([]);
    expect(t.log.of("batch-start")).toEqual([]);
  });

  it("EPERM captured from the cleaner → batch-abort naming the path once, pass stops", async () => {
    class Eperm extends RecordingCleaner {
      protected async clearPath(p: string): Promise<void> {
        this.cleared.push(p);
        console.error(
          `Failed to clear ${p}:`,
          Object.assign(new Error("EPERM: operation not permitted"), {
            code: "EPERM",
          }),
        );
      }
    }
    const t = twoBatches();
    const tmp = new Eperm("tmp", t.tmp.categories);
    const cleaners = { ...t.cleaners, tmp };
    const sink: string[] = [];
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      {
        ...t.deps,
        getCleaner: (id) => cleaners[id as keyof typeof cleaners],
        revalidate: rescan(cleaners),
        errorSink: (l) => sink.push(l),
      },
    );
    const aborts = t.log.of("batch-abort");
    expect(aborts).toEqual([
      {
        type: "batch-abort",
        cleanerId: "tmp",
        reason: "permission",
        path: P("a1"),
      },
    ]);
    expect(sink.some((l) => /EPERM/.test(l))).toBe(true);
    expect(r.aborted).toMatch(/permission/);
    expect(t.go.cleared).toEqual([]);
    expect(r.notReached).toEqual([t.items[2].key]);
  });

  it("a path left non-empty is not-cleared", async () => {
    const t = twoBatches();
    const w = world(t.cleaners, [P("a1"), P("a2"), P("b1"), P("g1")], {
      stubborn: [P("b1")],
    });
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      w.deps,
    );
    expect(r.notCleared).toEqual([P("b1")]);
    expect(w.log.of("batch-done")[0].notCleared).toEqual([P("b1")]);
    expect(r.cleared).not.toContain(P("b1"));
  });

  it("held items report their bytes as held", async () => {
    const t = twoBatches();
    t.plan.items[1] = { ...t.items[1], held: true, bytesOnVolume: 555 };
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      t.deps,
    );
    expect(r.heldBytes).toBe(555);
    expect(t.log.of("batch-done")[0].heldBytes).toBe(555);
  });

  it("allowManualIds reaches clearByCategory only for this batch's ids", async () => {
    const t = twoBatches();
    t.tmp.categories[1] = { ...t.tmp.categories[1], safety: "manual" };
    t.plan.items[1] = itemOf("tmp", t.tmp.categories[1]);
    const items = t.plan.items;
    await executePlan(
      t.plan,
      approve(items),
      { allowManualIds: ["t-b", "g-x"] },
      t.deps,
    );
    expect(t.tmp.cleared).toContain(P("b1"));
    expect(t.log.of("run-start")[0].allowManualIds).toEqual(["t-b", "g-x"]);
  });

  it("a cleaner with no clearByCategory → abort", async () => {
    const t = twoBatches();
    const bare = { name: "tmp" } as unknown as CleanerModule;
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      {
        ...t.deps,
        getCleaner: (id) => (id === "tmp" ? bare : t.go),
      },
    );
    expect(r.aborted).toMatch(/no clearByCategory/);
    expect(t.go.cleared).toEqual([]);
  });

  it("an unknown override that ignores approvedPaths is refused", async () => {
    class Rogue extends RecordingCleaner {
      async clearByCategory(ids: string[]) {
        return super.clearByCategory(ids, false);
      }
    }
    const t = twoBatches();
    const rogue = new Rogue("tmp", t.tmp.categories);
    const r = await executePlan(
      t.plan,
      approve(t.items),
      { allowManualIds: [] },
      {
        ...t.deps,
        getCleaner: (id) => (id === "tmp" ? rogue : t.go),
      },
    );
    expect(r.aborted).toMatch(/override/);
    expect(rogue.cleared).toEqual([]);
    expect(t.go.cleared).toEqual([]);
  });

  describe("batch identity", () => {
    const cases: [string, (t: ReturnType<typeof twoBatches>) => void][] = [
      ["dev change", (t) => (t.nodes[MOUNT].dev = 99)],
      ["realpath change", (t) => (t.nodes[MOUNT].real = "/Volumes/T 1")],
      ["mount ENOENT", (t) => delete t.nodes[MOUNT]],
      ["mount EIO", (t) => (t.nodes[MOUNT].error = "EIO")],
    ];
    function run(
      t: ReturnType<typeof twoBatches>,
      deps = t.deps,
      mutate?: () => void,
    ) {
      const reval = deps.revalidate;
      return executePlan(
        t.plan,
        approve(t.items),
        { allowManualIds: [] },
        {
          ...deps,
          revalidate: async (f, id) => {
            if (id === "go-build") mutate?.();
            return reval(f, id);
          },
        },
      );
    }
    function expectBatch2Untouched(
      t: ReturnType<typeof twoBatches>,
      r: Awaited<ReturnType<typeof executePlan>>,
    ) {
      expect(t.tmp.cleared.length).toBe(3);
      expect(t.go.cleared).toEqual([]);
      expect(r.aborted).toMatch(/drive identity/);
      expect(r.notReached).toEqual([t.items[2].key]);
      expect(t.log.of("batch-start").map((b) => b.cleanerId)).toEqual(["tmp"]);
    }

    it.each(cases)(
      "%s between batches → abort, batch 2 untouched",
      async (_n, m) => {
        const t = twoBatches();
        const before = JSON.stringify(vol.toJSON());
        const r = await run(t, t.deps, () => m(t));
        expectBatch2Untouched(t, r);
        expect(JSON.stringify(vol.toJSON())).toBe(before); // executor created nothing
      },
    );

    it("diskutil uuid change between batches → abort", async () => {
      const t = twoBatches();
      let uuid = UUID;
      const w = world(t.cleaners, [P("a1"), P("a2"), P("b1"), P("g1")], {
        uuid: () => uuid,
      });
      t.log = w.log;
      const r = await run(t, w.deps, () => (uuid = "U-2"));
      expect(w.calls.diskutil).toBe(2);
      expectBatch2Untouched(t, r);
    });

    it("diskutil timeout → abort", async () => {
      const t = twoBatches();
      let hang = false;
      const real = t.deps.diskutilInfo!;
      const r = await run(
        t,
        {
          ...t.deps,
          diskutilInfo: (m) =>
            hang ? new Promise<string>(() => undefined) : real(m),
        },
        () => (hang = true),
      );
      expectBatch2Untouched(t, r);
    });
  });

  describe("VITEST guard", () => {
    it("no injected getCleaner → throws before anything is written", async () => {
      const t = twoBatches();
      const { getCleaner: _omit, ...rest } = t.deps;
      await expect(
        executePlan(t.plan, approve(t.items), { allowManualIds: [] }, rest),
      ).rejects.toThrow(/getCleaner must be injected/);
      expect(t.log.entries).toEqual([]);
    });

    it("a delete target outside the test root → throws, nothing deleted", async () => {
      const out = new RecordingCleaner("tmp", [cat("o", ["/outside/o1"])]);
      const items = [itemOf("tmp", out.categories[0])];
      const w = world({ tmp: out }, ["/outside/o1"]);
      await expect(
        executePlan(
          planOf(items),
          approve(items),
          { allowManualIds: [] },
          w.deps,
        ),
      ).rejects.toThrow(/outside test root/);
      expect(out.cleared).toEqual([]);
      expect(w.log.of("batch-start")).toEqual([]);
    });

    it("no registered root → throws", async () => {
      const t = twoBatches();
      delete process.env[TEST_DELETE_ROOT_ENV];
      await expect(
        executePlan(t.plan, approve(t.items), { allowManualIds: [] }, t.deps),
      ).rejects.toThrow(new RegExp(TEST_DELETE_ROOT_ENV));
      expect(t.tmp.cleared).toEqual([]);
    });
  });

  it("real deletes under the temp root (memfs): cleared vs not-cleared from readdir", async () => {
    const root = tr.current;
    const a = root.dir("cache/a");
    root.file("cache/a/one");
    root.file("cache/a/two");
    const b = root.dir("cache/b");
    root.file("cache/b/keep");
    const deleting = new RecordingCleaner("tmp", [cat("a", [a])], root.root);
    const recording = new RecordingCleaner("go-build", [cat("b", [b])]); // records, deletes nothing
    const cleaners = { tmp: deleting, "go-build": recording };
    const dev = fs.lstatSync(root.root).dev;
    const items = [
      {
        ...itemOf("tmp", deleting.categories[0]),
        paths: [{ path: a, real: a, dev, link: false }],
      },
      {
        ...itemOf("go-build", recording.categories[0]),
        paths: [{ path: b, real: b, dev, link: false }],
      },
    ];
    const plan = planOf(items, {
      mount: root.root,
      mountRealpath: root.root,
      stDev: dev,
    });
    const log = auditLog();
    const r = await executePlan(
      plan,
      approve(items),
      { allowManualIds: [] },
      {
        getCleaner: (id) => cleaners[id as keyof typeof cleaners],
        diskutilInfo: async () => plist({ VolumeName: "T", VolumeUUID: UUID }),
        statfs: async () => ({ bavail: 1, bsize: 1 }),
        readPause: async () => null,
        audit: log.audit,
        revalidate: rescan(cleaners),
        removePlan: async () => undefined,
        signals: new EventEmitter(),
        protectedPaths: () => [],
      },
    );
    expect(r.cleared).toEqual([a]);
    expect(r.notCleared).toEqual([b]);
    expect(fs.readdirSync(a)).toEqual([]);
    expect(fs.existsSync(a)).toBe(true); // clearPath keeps the dir
    expect(fs.readdirSync(b)).toEqual(["keep"]);
  });

  it("a path swapped for a symlink during clearByCategory's own rescan is skipped; the link target is untouched", async () => {
    const root = tr.current;
    const a = root.dir("cache/a");
    root.file("cache/a/one");
    const precious = root.dir("precious");
    root.file("precious/keep");
    // A BaseCleaner whose delete primitive is the real one, guarded only by "resolves inside the root"
    // (RecordingCleaner refuses any symlink itself, which would hide the bug).
    class LinkFollowing extends RecordingCleaner {
      protected async clearPath(p: string): Promise<void> {
        const rel = path.relative(root.root, fs.realpathSync(p));
        if (!rel || rel.startsWith("..")) throw new Error(`outside: ${p}`);
        this.cleared.push(p);
        await BaseCleaner.prototype["clearPath"].call(this, p);
      }
    }
    const cleaner = new LinkFollowing("tmp", [cat("a", [a])]);
    const dev = fs.lstatSync(root.root).dev;
    const items = [
      {
        ...itemOf("tmp", cleaner.categories[0]),
        paths: [{ path: a, real: a, dev, link: false }],
      },
    ];
    // scan 1 = revalidation, then step 4.5 passes; scan 2 = clearByCategory's rescan: swap now
    cleaner.onScan = (n) => {
      if (n !== 2) return;
      fs.rmSync(a, { recursive: true, force: true });
      fs.symlinkSync(precious, a);
    };
    const log = auditLog();
    const r = await executePlan(
      planOf(items, { mount: root.root, mountRealpath: root.root, stDev: dev }),
      approve(items),
      { allowManualIds: [] },
      {
        getCleaner: () => cleaner,
        diskutilInfo: async () => plist({ VolumeName: "T", VolumeUUID: UUID }),
        statfs: async () => ({ bavail: 1, bsize: 1 }),
        readPause: async () => null,
        audit: log.audit,
        revalidate: rescan({ tmp: cleaner }),
        removePlan: async () => undefined,
        signals: new EventEmitter(),
        protectedPaths: () => [],
        errorSink: () => undefined,
      },
    );
    expect(fs.readdirSync(precious)).toEqual(["keep"]);
    expect(cleaner.cleared).toEqual([]);
    expect(r.cleared).toEqual([]);
  });
});

describe("checkIdentity (plan §9.3)", () => {
  const drive = planOf([]).drive;
  const deps = (nodes: Record<string, FakeNode>, uuid = UUID) => {
    const pfs = fakePathFs(nodes);
    return {
      lstat: pfs.lstat,
      realpath: pfs.realpath,
      diskutilInfo: async () => plist({ VolumeName: "T", VolumeUUID: uuid }),
      fsTimeoutMs: 20,
      diskutilTimeoutMs: 20,
    };
  };

  it("ok when dev, realpath and uuid match", async () => {
    expect(await checkIdentity(drive, deps({ [MOUNT]: { dev: DEV } }))).toEqual(
      {
        ok: true,
      },
    );
  });

  it.each([
    ["symlinked mount", { [MOUNT]: { dev: DEV, link: true } }, UUID],
    ["other dev", { [MOUNT]: { dev: 8 } }, UUID],
    ["other realpath", { [MOUNT]: { dev: DEV, real: "/x" } }, UUID],
    ["other uuid", { [MOUNT]: { dev: DEV } }, "U-9"],
    ["missing mount", {}, UUID],
  ] as [string, Record<string, FakeNode>, string][])(
    "%s → mismatch",
    async (_n, nodes, uuid) => {
      expect(await checkIdentity(drive, deps(nodes, uuid))).toHaveProperty(
        "mismatch",
      );
    },
  );
});
