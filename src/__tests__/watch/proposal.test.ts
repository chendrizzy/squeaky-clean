import { describe, expect, it } from "vitest";
import type { CacheCategory, CleanerModule } from "../../types";
import {
  buildPlan,
  isUseful,
  planCleanersFor,
  revalidate,
  scanCleaner,
  type ProposalDeps,
} from "../../watch/proposal";
import { itemKey, type PlanDrive } from "../../watch/types";
import {
  fakeCategory,
  fakePathFs,
  fakeResolver,
  GiB,
  RecordingCleaner,
  type FakeNode,
} from "./fakes";

const M = "/Volumes/LOW";
const drive: PlanDrive = {
  uuid: "U-LOW",
  volumeName: "LOW",
  mount: M,
  mountRealpath: M,
  stDev: 7,
  containerRef: null,
};

const cat = (id: string, o: Partial<CacheCategory> = {}): CacheCategory =>
  fakeCategory({
    id,
    paths: [`${M}/c/${id}`],
    size: GiB,
    matched: true,
    safety: "safe",
    ...o,
  });

function world(
  cleaners: Record<string, CleanerModule>,
  nodes: Record<string, FakeNode> = {},
  links: Record<string, string> = {},
) {
  const pfs = fakePathFs(nodes);
  // every path under the drive exists on dev 7 unless a node says otherwise
  const lstat = async (p: string) => {
    if (!(p in nodes) && p.startsWith(M + "/"))
      return { dev: 7, isSymbolicLink: () => false };
    return pfs.lstat(p);
  };
  const realpath = async (p: string) =>
    !(p in nodes) && p.startsWith(M + "/") ? p : pfs.realpath(p);
  const deps: ProposalDeps = {
    getCleaner: (id) => cleaners[id],
    lstat,
    realpath,
    resolveVolume: fakeResolver(links),
    now: () => Date.parse("2026-12-15T12:00:00Z"),
    budgetMs: 20,
    newRunId: () => "plan-1",
  };
  return { deps, nodes };
}

describe("scanCleaner / toItem", () => {
  it("a cache symlinked to another drive counts 0 and is dropped", async () => {
    const c = new RecordingCleaner("app-caches", [cat("linked"), cat("here")]);
    const { deps } = world(
      { "app-caches": c },
      {},
      { [`${M}/c/linked`]: "/Volumes/OTHER/linked" },
    );
    const s = await scanCleaner("app-caches", drive, deps);
    expect(s.items.map((i) => i.categoryId)).toEqual(["here"]);
    expect(s.excluded).toBe(1);
  });

  it("drops a path whose realpath is on another device", async () => {
    const p2 = `${M}/c/two`;
    const c = new RecordingCleaner("app-caches", [
      cat("multi", { paths: [`${M}/c/one`, p2] }),
    ]);
    const { deps } = world({ "app-caches": c }, { [p2]: { dev: 99 } });
    const s = await scanCleaner("app-caches", drive, deps);
    expect(s.items[0].paths.map((p) => p.path)).toEqual([`${M}/c/one`]);
  });

  it("records link, real and dev per path", async () => {
    const p = `${M}/c/l`;
    const c = new RecordingCleaner("tmp", [
      fakeCategory({ id: "l", paths: [p], size: GiB }),
    ]);
    const { deps } = world(
      { tmp: c },
      { [p]: { dev: 7, link: true, real: `${M}/real` } },
    );
    const s = await scanCleaner("tmp", drive, deps);
    expect(s.items[0].paths).toEqual([
      { path: p, real: `${M}/real`, dev: 7, link: true },
    ]);
    expect(s.items[0].key).toBe(itemKey("tmp", "l"));
  });

  it("two categories with the same id are both dropped and counted", async () => {
    const c = new RecordingCleaner("app-caches", [
      cat("dup", { paths: [`${M}/c/a`] }),
      cat("dup", { paths: [`${M}/c/b`] }),
      cat("ok"),
    ]);
    const { deps } = world({ "app-caches": c });
    const s = await scanCleaner("app-caches", drive, deps);
    expect(s.items.map((i) => i.categoryId)).toEqual(["ok"]);
    expect(s.excluded).toBe(2);
  });

  it("a timeout marks the scan partial with no items", async () => {
    const c = new RecordingCleaner("tmp", [cat("t")]);
    c.getCacheCategories = () => new Promise<CacheCategory[]>(() => {});
    const { deps } = world({ tmp: c });
    expect(await scanCleaner("tmp", drive, deps)).toEqual({
      items: [],
      excluded: 0,
      partial: true,
    });
  });

  it("a cleaner with no getCacheCategories adds 1 to excluded", async () => {
    const bare = {
      name: "node-gyp",
      clear: async () => {
        throw new Error("never");
      },
    } as unknown as CleanerModule;
    const { deps } = world({ "node-gyp": bare });
    expect(await scanCleaner("node-gyp", drive, deps)).toEqual({
      items: [],
      excluded: 1,
      partial: false,
    });
  });
});

describe("buildPlan", () => {
  it("never scans jetbrains", () => {
    expect(planCleanersFor({ excludeCleaners: [] })).not.toContain("jetbrains");
    expect(planCleanersFor({ excludeCleaners: ["tmp"] })).not.toContain("tmp");
  });

  it("held items count 0; needs-look sums apart; throw marks partial", async () => {
    const scratch = new RecordingCleaner("agent-scratch", [
      cat("move", { safety: "manual", held: true, size: 5 * GiB }),
      cat("purge", { safety: "probably-safe", size: 2 * GiB }),
    ]);
    const arts = new RecordingCleaner("project-artifacts", [
      cat("young", { safety: "caution", size: 3 * GiB }),
    ]);
    const tmp = new RecordingCleaner("tmp", []);
    tmp.getCacheCategories = async () => {
      throw new Error("boom");
    };
    const { deps } = world({
      "agent-scratch": scratch,
      "project-artifacts": arts,
      tmp,
    });
    const plan = await buildPlan(drive, { excludeCleaners: [] }, "hash", deps);
    expect(plan.readyBytes).toBe(2 * GiB);
    expect(plan.needsLookBytes).toBe(3 * GiB);
    expect(plan.items.find((i) => i.categoryId === "move")!.held).toBe(true);
    expect(plan.partial).toBe(true);
    // app-caches, go-build, node-gyp have no cleaner here
    expect(plan.excludedCount).toBe(3);
    expect(plan.planId).toBe("plan-1");
    expect(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt)).toBe(
      24 * 3600_000,
    );
    expect(plan.deferredUntil).toBeNull();
    expect(scratch.cleared).toEqual([]);
  });

  it("below minUsefulGiB is not useful", async () => {
    const tmp = new RecordingCleaner("tmp", [
      fakeCategory({ id: "t", paths: [`${M}/c/t`], size: 0.5 * GiB }),
    ]);
    const { deps } = world({ tmp });
    const plan = await buildPlan(drive, { excludeCleaners: [] }, "h", deps);
    expect(isUseful(plan, 1)).toBe(false);
    expect(isUseful(plan, 0.5)).toBe(true);
  });
});

describe("revalidate", () => {
  async function setup() {
    const c = new RecordingCleaner("app-caches", [
      cat("paths"),
      cat("tier"),
      cat("matched"),
      cat("dev"),
      cat("link"),
      cat("size"),
      cat("same"),
    ]);
    const w = world({ "app-caches": c });
    const frozen = (await scanCleaner("app-caches", drive, w.deps)).items;
    expect(frozen).toHaveLength(7);
    return { c, w, frozen };
  }

  it("drops changed path set, tier, matched, dev and link; keeps size-only; offers nothing new", async () => {
    const { c, w, frozen } = await setup();
    const by = (id: string) => c.categories.find((x) => x.id === id)!;
    by("paths").paths.push(`${M}/c/extra`);
    by("tier").safety = "caution";
    by("matched").matched = false;
    w.nodes[`${M}/c/dev`] = { dev: 8 };
    w.nodes[`${M}/c/link`] = { dev: 7, link: true, real: `${M}/c/link` };
    by("size").size = 3 * GiB;
    c.categories.push(cat("new"));
    const r = await revalidate(frozen, "app-caches", { ...w.deps, drive });
    expect(r.kept.map((i) => i.categoryId).sort()).toEqual(["same", "size"]);
    expect(r.changed.sort()).toEqual(
      ["dev", "link", "matched", "paths", "tier"].map((id) =>
        itemKey("app-caches", id),
      ),
    );
  });

  it("a fresh duplicate id or a failed scan keeps nothing", async () => {
    const { c, w, frozen } = await setup();
    c.categories.push(cat("same", { paths: [`${M}/c/other`] }));
    let r = await revalidate(frozen, "app-caches", { ...w.deps, drive });
    expect(r.changed).toContain(itemKey("app-caches", "same"));
    c.getCacheCategories = async () => {
      throw new Error("x");
    };
    r = await revalidate(frozen, "app-caches", { ...w.deps, drive });
    expect(r.kept).toEqual([]);
    expect(r.changed).toHaveLength(7);
  });

  it("only looks at the named cleaner's items", async () => {
    const { w, frozen } = await setup();
    const other = { ...frozen[0], cleanerId: "tmp", key: itemKey("tmp", "x") };
    const r = await revalidate([...frozen, other], "app-caches", {
      ...w.deps,
      drive,
    });
    expect(r.changed).not.toContain(other.key);
    expect(r.kept).not.toContain(other);
  });
});
