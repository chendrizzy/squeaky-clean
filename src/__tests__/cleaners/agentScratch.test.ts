import { beforeEach, describe, expect, it } from "vitest";
import { vol } from "memfs";
import {
  AgentScratchCleaner,
  AgentScratchSettings,
  clampTrashDays,
} from "../../cleaners/agentScratch";

// memfs gives every node ctime = real now, so the cleaner's clock runs 30 days
// ahead: untouched nodes read as 30 days idle, and "recent" ones get an mtime
// in that future.
const DAY = 86_400_000;
const NOW = Date.now() + 30 * DAY;
const HOME = "/home/testuser";
const ROOT = "/scratch";

function cleaner(s: Partial<AgentScratchSettings> = {}) {
  return new AgentScratchCleaner({
    now: () => NOW,
    home: () => HOME,
    settings: () => ({ roots: [ROOT], activeNames: [], trashDays: 2, ...s }),
    devOf: async () => 1,
  });
}

function touch(p: string, msAgo: number) {
  const t = (NOW - msAgo) / 1000;
  vol.utimesSync(p, t, t);
}

function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

beforeEach(() => {
  vol.reset();
  vol.fromJSON({
    [`${ROOT}/old-run/a.txt`]: "x".repeat(100),
    [`${ROOT}/old-run/sub/b.txt`]: "y".repeat(100),
    [`${ROOT}/fresh-run/a.txt`]: "x".repeat(100),
    [`${ROOT}/fresh-run/sub/new.txt`]: "z".repeat(100),
    [`${ROOT}/keep-me/a.txt`]: "x".repeat(100),
  });
  // one file deep inside fresh-run was changed 2 days ago
  touch(`${ROOT}/fresh-run/sub/new.txt`, 2 * DAY);
});

const ids = (cats: { id: string }[]) => cats.map((c) => c.id).sort();

describe("agent-scratch", () => {
  it("is unavailable and offers nothing without roots", async () => {
    const c = cleaner({ roots: [] });
    expect(await c.isAvailable()).toBe(false);
    expect(await c.getCacheCategories()).toEqual([]);
  });

  it("offers each idle child of a root as its own manual category", async () => {
    const cats = await cleaner().getCacheCategories();
    const old = cats.find((c) => c.id === `agent-scratch:${ROOT}/old-run`);
    expect(old?.safety).toBe("manual");
    expect(old?.held).toBe(true); // moved to trash: frees 0 now
    expect(old?.matched).toBe(true);
    expect(old?.size).toBeGreaterThan(0);
  });

  it("skips a folder with any file changed in the last 14 days", async () => {
    const cats = await cleaner().getCacheCategories();
    expect(ids(cats)).not.toContain(`agent-scratch:${ROOT}/fresh-run`);
  });

  it("skips a symlinked child", async () => {
    vol.mkdirSync("/elsewhere/data", { recursive: true });
    vol.writeFileSync("/elsewhere/data/f", "x".repeat(100));
    vol.symlinkSync("/elsewhere/data", `${ROOT}/linked`);
    const cats = await cleaner().getCacheCategories();
    expect(ids(cats)).not.toContain(`agent-scratch:${ROOT}/linked`);
  });

  it("skips names in activeNames", async () => {
    const cats = await cleaner({
      activeNames: ["keep-me"],
    }).getCacheCategories();
    expect(ids(cats)).not.toContain(`agent-scratch:${ROOT}/keep-me`);
    expect(ids(cats)).toContain(`agent-scratch:${ROOT}/old-run`);
  });

  it("never clears a manual folder without explicit per-id consent (force cannot bypass)", async () => {
    const c = cleaner();
    const id = `agent-scratch:${ROOT}/old-run`;
    const all = await c.clear(false);
    const byId = await c.clearByCategory([id], false);
    expect(all.clearedPaths).toEqual([]);
    expect(byId.clearedPaths).toEqual([]);
    expect(vol.existsSync(`${ROOT}/old-run/a.txt`)).toBe(true);
  });

  it("dry run moves nothing and reports the folder as held, not freed", async () => {
    const c = cleaner();
    const id = `agent-scratch:${ROOT}/old-run`;
    const r = await c.clearByCategory([id], true, undefined, undefined, [id]);
    expect(r.clearedPaths).toEqual([`${ROOT}/old-run`]);
    expect(r.heldBytes).toBe(r.sizeBefore);
    expect(r.sizeAfter).toBe(r.sizeBefore); // freed = 0
    expect(vol.existsSync(`${ROOT}/old-run/a.txt`)).toBe(true);
    expect(vol.existsSync(`${HOME}/.squeaky-trash`)).toBe(false);
  });

  it("purge lists only .squeaky-trash/<date> dirs older than trashDays", async () => {
    const trash = `${HOME}/.squeaky-trash`;
    for (const ago of [0, 1, 3]) {
      vol.mkdirSync(`${trash}/${localDate(NOW - ago * DAY)}/x`, {
        recursive: true,
      });
      vol.writeFileSync(`${trash}/${localDate(NOW - ago * DAY)}/x/f`, "abc");
    }
    vol.mkdirSync(`${trash}/not-a-date`, { recursive: true });

    const purgeOf = async (trashDays: number) =>
      (await cleaner({ trashDays }).getCacheCategories()).find(
        (c) => c.id === "agent-scratch:squeaky-trash",
      );

    const two = await purgeOf(2);
    expect(two?.safety).toBe("manual");
    expect(two?.paths).toEqual([`${trash}/${localDate(NOW - 3 * DAY)}`]);

    const one = await purgeOf(1);
    expect(one?.paths.sort()).toEqual(
      [
        `${trash}/${localDate(NOW - 3 * DAY)}`,
        `${trash}/${localDate(NOW - 1 * DAY)}`,
      ].sort(),
    );
  });

  it("clamps trashDays to 1-2 (default 2)", () => {
    expect(clampTrashDays(undefined)).toBe(2);
    expect(clampTrashDays("3")).toBe(2);
    expect(clampTrashDays(7)).toBe(2);
    expect(clampTrashDays(0)).toBe(1);
    expect(clampTrashDays(-4)).toBe(1);
    expect(clampTrashDays(1)).toBe(1);
  });

  it("offers ~/.claude session files older than 14 days as matched probably-safe", async () => {
    vol.fromJSON({
      [`${HOME}/.claude/shell-snapshots/old.sh`]: "x".repeat(50),
      [`${HOME}/.claude/shell-snapshots/new.sh`]: "x".repeat(50),
    });
    touch(`${HOME}/.claude/shell-snapshots/new.sh`, 1 * DAY);
    const cat = (await cleaner().getCacheCategories()).find(
      (c) => c.id === "agent-scratch:claude-shell-snapshots",
    );
    expect(cat?.safety).toBe("probably-safe");
    expect(cat?.matched).toBe(true);
    expect(cat?.paths).toEqual([`${HOME}/.claude/shell-snapshots/old.sh`]);
  });

  it("per-volume lines count only deleted bytes; moved (held) bytes are not freed", async () => {
    vol.fromJSON({ [`${HOME}/.claude/debug/old.log`]: "x".repeat(50) });
    const c = new AgentScratchCleaner({
      now: () => NOW,
      home: () => HOME,
      settings: () => ({ roots: [ROOT], activeNames: [], trashDays: 2 }),
      devOf: async (p) => (p === "/" ? 0 : 1),
      mountRootOf: async () => ROOT,
    });
    const move = `agent-scratch:${ROOT}/old-run`;
    const del = "agent-scratch:claude-debug";
    const r = await c.clearByCategory(
      [move, del],
      false,
      undefined,
      undefined,
      [move],
    );
    expect(r.heldBytes).toBeGreaterThan(0);
    expect(r.heldNote).toContain(".squeaky-trash");
    const freed = (r.sizeBefore ?? 0) - (r.sizeAfter ?? 0);
    expect(freed).toBeGreaterThan(0);
    expect(freed).toBeLessThan(r.sizeBefore ?? 0); // held bytes are not freed
    const sum = Object.values(r.volumeBreakdown ?? {}).reduce(
      (a, b) => a + b,
      0,
    );
    expect(sum).toBe(freed);
    expect(vol.existsSync(`${HOME}/.claude/debug/old.log`)).toBe(false);
    expect(vol.existsSync(`${ROOT}/old-run`)).toBe(false);
  });

  it.skipIf(process.platform === "linux")(
    "matches activeNames case-insensitively on case-insensitive filesystems",
    async () => {
      const cats = await cleaner({
        activeNames: ["KEEP-ME"],
      }).getCacheCategories();
      expect(ids(cats)).not.toContain(`agent-scratch:${ROOT}/keep-me`);
    },
  );
});
