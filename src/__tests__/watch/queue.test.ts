import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import { watchPaths } from "../../watch/home";
import {
  deferPlan,
  DeferRefusedError,
  isDeferred,
  pruneQueue,
  putPlan,
  QueueBusyError,
  readQueue,
  removePlan,
  withQueueLock,
  writeQueue,
  type AcquireFn,
} from "../../watch/queue";
import { PLAN_TTL_MS, type Plan } from "../../watch/types";

const H = "/wh";
const p = watchPaths(H);
const NOW = Date.parse("2026-12-15T12:00:00Z");

function plan(id: string, uuid: string, createdAt = NOW): Plan {
  return {
    planId: id,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(createdAt + PLAN_TTL_MS).toISOString(),
    drive: {
      uuid,
      volumeName: uuid,
      mount: `/Volumes/${uuid}`,
      mountRealpath: `/Volumes/${uuid}`,
      stDev: 1,
      containerRef: null,
    },
    safetyHash: "h",
    partial: false,
    items: [],
    excludedCount: 0,
    readyBytes: 0,
    needsLookBytes: 0,
    deferredUntil: null,
    deferredBy: null,
    cliDefersInARow: 0,
    lastNeed: null,
  };
}

beforeEach(() => {
  fs.rmSync(H, { recursive: true, force: true });
  fs.mkdirSync(H, { recursive: true });
});

describe("queue file", () => {
  it("missing → empty; round-trips; 0600; no temp left", async () => {
    expect(await readQueue(p)).toEqual({ version: 1, plans: [] });
    const q = putPlan({ version: 1, plans: [] }, plan("a", "U1"));
    await writeQueue(p, q);
    expect(await readQueue(p)).toEqual(q);
    expect(fs.statSync(p.queue).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(H)).toEqual(["queue.json"]);
  });

  it("corrupt → renamed aside, empty, one stderr line", async () => {
    fs.writeFileSync(p.queue, "{nope");
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(await readQueue(p, { now: 5 })).toEqual({ version: 1, plans: [] });
    expect(fs.readdirSync(H)).toEqual(["queue.json.corrupt-5"]);
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("wrong version is corrupt; dryRun leaves it in place", async () => {
    fs.writeFileSync(p.queue, JSON.stringify({ version: 2, plans: [] }));
    expect(await readQueue(p, { dryRun: true })).toEqual({
      version: 1,
      plans: [],
    });
    expect(fs.readdirSync(H)).toEqual(["queue.json"]);
  });

  it("fsyncs the temp file before the rename and the directory after it", async () => {
    const events: string[] = [];
    const open = (async (f: string, flags: string, mode?: number) => {
      const fh = await fs.promises.open(f, flags, mode);
      const sync = fh.sync.bind(fh);
      fh.sync = async () => {
        events.push(`sync ${f}`);
        return sync();
      };
      return fh;
    }) as unknown as typeof fs.promises.open;
    await writeQueue(
      p,
      { version: 1, plans: [plan("a", "U1")] },
      {
        open,
        platform: "darwin",
        fsyncDir: async (d) => void events.push(`dir ${d}`),
      },
    );
    expect(events[0]).toMatch(/^sync .*\.queue\.json\..*\.tmp$/);
    expect(events.at(-1)).toBe(`dir ${H}`);
    expect((await readQueue(p)).plans[0].planId).toBe("a");
  });

  it("a failed write throws, keeps the old file and leaves no temp", async () => {
    await writeQueue(p, { version: 1, plans: [plan("old", "U1")] });
    const ren = vi
      .spyOn(fs.promises, "rename")
      .mockRejectedValueOnce(
        Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }),
      );
    await expect(
      writeQueue(p, { version: 1, plans: [plan("new", "U1")] }),
    ).rejects.toThrow("ENOSPC");
    ren.mockRestore();
    expect((await readQueue(p)).plans[0].planId).toBe("old");
    expect(fs.readdirSync(H)).toEqual(["queue.json"]);
  });
});

describe("queue rules", () => {
  it("one plan per drive: a newer plan replaces the old", () => {
    let q = putPlan({ version: 1, plans: [] }, plan("a", "U1"));
    q = putPlan(q, plan("b", "U2"));
    q = putPlan(q, plan("c", "U1"));
    expect(q.plans.map((x) => x.planId).sort()).toEqual(["b", "c"]);
    expect(removePlan(q, "c").plans.map((x) => x.planId)).toEqual(["b"]);
  });

  it("expired plans and plans for drives gone from config are pruned", () => {
    const q = {
      version: 1 as const,
      plans: [
        plan("old", "U1", NOW - PLAN_TTL_MS - 1),
        plan("live", "U2"),
        plan("gone", "U3"),
      ],
    };
    expect(pruneQueue(q, NOW).plans.map((x) => x.planId)).toEqual([
      "live",
      "gone",
    ]);
    const vol = (id: string, level = 2, excludeCleaners: string[] = []) => ({
      id,
      level,
      excludeCleaners,
    });
    expect(
      pruneQueue(q, NOW, [vol("U1"), vol("U2")]).plans.map((x) => x.planId),
    ).toEqual(["live"]);
  });

  it("plans for a drive no longer level 2, or holding an item of a now-excluded cleaner, are pruned", () => {
    const withItem = (id: string, uuid: string, cleanerId: string): Plan => ({
      ...plan(id, uuid),
      items: [{ cleanerId } as Plan["items"][number]],
    });
    const q = {
      version: 1 as const,
      plans: [
        withItem("lvl1", "U1", "tmp"),
        withItem("excl", "U2", "project-artifacts"),
        withItem("ok", "U3", "tmp"),
      ],
    };
    const kept = pruneQueue(q, NOW, [
      { id: "U1", level: 1, excludeCleaners: [] },
      { id: "U2", level: 2, excludeCleaners: ["project-artifacts"] },
      { id: "U3", level: 2, excludeCleaners: ["project-artifacts"] },
    ]);
    expect(kept.plans.map((x) => x.planId)).toEqual(["ok"]);
  });
});

describe("defer", () => {
  const o = { now: NOW, snoozeHours: 4 };

  it("CLI defer is capped at snoozeHours; third in a row refused", () => {
    let pl = deferPlan(plan("a", "U1"), { ...o, hours: 168, by: "cli" });
    expect(pl.deferredUntil).toBe(new Date(NOW + 4 * 3600_000).toISOString());
    expect(pl.deferredBy).toBe("cli");
    expect(isDeferred(pl, NOW)).toBe(true);
    expect(isDeferred(pl, NOW + 4 * 3600_000)).toBe(false);
    pl = deferPlan(pl, { ...o, hours: 1, by: "cli" });
    expect(pl.cliDefersInARow).toBe(2);
    expect(() => deferPlan(pl, { ...o, hours: 1, by: "cli" })).toThrow(
      DeferRefusedError,
    );
  });

  it("a TTY defer is not capped and resets the count", () => {
    let pl = deferPlan(plan("a", "U1"), { ...o, hours: 1, by: "cli" });
    pl = deferPlan(pl, { ...o, hours: 1, by: "cli" });
    pl = deferPlan(pl, { ...o, hours: 168, by: "tty" });
    expect(pl.cliDefersInARow).toBe(0);
    expect(pl.deferredUntil).toBe(new Date(NOW + 168 * 3600_000).toISOString());
    expect(() => deferPlan(pl, { ...o, hours: 1, by: "cli" })).not.toThrow();
  });
});

describe("withQueueLock", () => {
  it("takes queue.lock in the watch home with a 5 s wait and releases", async () => {
    const release = vi.fn(async () => undefined);
    const acquire = vi.fn(async () => ({ runId: "r", release }));
    const out = await withQueueLock(p, async () => 42, {
      acquire: acquire as unknown as AcquireFn,
    });
    expect(out).toBe(42);
    expect(acquire).toHaveBeenCalledWith(
      { home: H },
      { name: "queue.lock", waitMs: 5000 },
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("contention fails cleanly with QueueBusyError and never runs fn", async () => {
    const fn = vi.fn(async () => 1);
    await expect(
      withQueueLock(p, fn, {
        acquire: (async () => null) as unknown as AcquireFn,
      }),
    ).rejects.toBeInstanceOf(QueueBusyError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("releases when fn throws", async () => {
    const release = vi.fn(async () => undefined);
    await expect(
      withQueueLock(
        p,
        async () => {
          throw new Error("x");
        },
        {
          acquire: (async () => ({
            runId: "r",
            release,
          })) as unknown as AcquireFn,
        },
      ),
    ).rejects.toThrow("x");
    expect(release).toHaveBeenCalledTimes(1);
  });
});
