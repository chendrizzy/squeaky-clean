import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import { vol } from "memfs";
import {
  MAX_PICK_ROWS,
  watchDeferCommand,
  watchReviewCommand,
  type PlanIO,
  type WatchCmdDeps,
} from "../../commands/watch";
import { watchPaths } from "../../watch/home";
import { PromptTimeoutError, TtyUnavailableError } from "../../watch/tty";
import type { Plan, PlanItem } from "../../watch/types";
import type { ApprovedItem, ExecuteResult } from "../../watch/execute";
import type { SafetyTier, UserConfig } from "../../types";
import { GiB, fakeWorld } from "../watch/fakes";

// memfs backs fs. Nothing here deletes: runPlan, buildPlan, the locks and the tty are fakes, and the
// stdin prompt (d.prompt) throws if review ever used it.
const NOW = new Date(2026, 11, 15, 12, 0).getTime();
const paths = watchPaths("/wh");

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

const cfg = (level = 2) =>
  ({
    diskWatch: {
      enabled: true,
      volumes: [{ id: "CHX", label: "CHENDRIX", thresholdGiB: 50, level }],
    },
  }) as unknown as UserConfig;

function item(
  cleanerId: string,
  categoryId: string,
  tier: SafetyTier,
  gib = 2,
): PlanItem {
  return {
    key: `${cleanerId}\u0000${categoryId}`,
    cleanerId,
    categoryId,
    name: categoryId,
    tier,
    matched: true,
    group: tier === "safe" || tier === "probably-safe" ? "ready" : "needs-look",
    held: false,
    paths: [
      {
        path: `/Volumes/CHENDRIX/x/${categoryId}`,
        real: `/Volumes/CHENDRIX/x/${categoryId}`,
        dev: 20,
        link: false,
      },
    ],
    sizeBytes: gib * GiB,
    bytesOnVolume: gib * GiB,
  };
}

function makePlan(items: PlanItem[], over: Partial<Plan> = {}): Plan {
  const sum = (g: string) =>
    items.filter((i) => i.group === g).reduce((s, i) => s + i.bytesOnVolume, 0);
  return {
    planId: "plan0001-1-0",
    createdAt: new Date(NOW - 3600_000).toISOString(),
    expiresAt: new Date(NOW + 20 * 3600_000).toISOString(),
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
    excludedCount: 3,
    readyBytes: sum("ready"),
    needsLookBytes: sum("needs-look"),
    deferredUntil: null,
    deferredBy: null,
    cliDefersInARow: 0,
    lastNeed: null,
    ...over,
  };
}

const READY = item("app-caches", "app-caches-Foo", "safe", 5);
const CAUTION = item("project-artifacts", "pa-node_modules", "caution", 9);
const MANUAL = item("agent-scratch", "as-move-x", "manual", 3);
const PLAN = makePlan([READY, CAUTION, MANUAL]);

const queueBytes = () =>
  fs.existsSync(paths.queue) ? fs.readFileSync(paths.queue, "utf8") : null;
const auditLines = () =>
  fs.existsSync(paths.audit)
    ? fs
        .readFileSync(paths.audit, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
const seedQueue = (plans: Plan[]) => {
  fs.mkdirSync("/wh/stamps", { recursive: true, mode: 0o700 });
  fs.writeFileSync(paths.queue, JSON.stringify({ version: 1, plans }));
};

const RESULT: ExecuteResult = {
  executed: [],
  changed: [],
  notReached: [],
  cleared: ["/Volumes/CHENDRIX/x/app-caches-Foo"],
  notCleared: [],
  heldBytes: 0,
  statfsBefore: 30 * GiB,
  statfsAfter: 35 * GiB,
};

function setup(answers: unknown[], over: Partial<WatchCmdDeps> = {}) {
  const events: string[] = [];
  const printed: string[] = [];
  const questions: Record<string, unknown>[] = [];
  const session = {
    prompt: vi.fn(async (q: unknown) => {
      events.push("prompt");
      questions.push((q as Record<string, unknown>[])[0]);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      if (a === undefined) throw new Error("unexpected prompt");
      return a;
    }),
    print: (t: string) => void printed.push(t),
    close: vi.fn(),
  };
  const runPlan = vi.fn(
    async (
      pl: Plan,
      approved: ApprovedItem[],
      _allow: string[],
      io: PlanIO,
    ): Promise<ExecuteResult> => {
      events.push("run");
      await io.removePlan(pl.planId);
      return { ...RESULT, executed: approved.map((a) => a.key) };
    },
  );
  const d: Partial<WatchCmdDeps> = {
    platform: "darwin",
    now: () => NOW,
    uptimeSec: () => 3600,
    paths,
    volumes: world().deps,
    loadConfig: () => cfg(),
    prompt: vi.fn(async () => {
      throw new Error("stdin prompt must never be used by review");
    }) as unknown as WatchCmdDeps["prompt"],
    ancestry: vi.fn(async () => ({ ok: true as const })),
    openTty: vi.fn(() => session),
    queueAcquire: vi.fn(async () => {
      events.push("queue.lock");
      return {
        runId: "q",
        release: async () => void events.push("queue.unlock"),
      };
    }),
    withAgentLock: vi.fn(async <T>(fn: () => Promise<T>) => {
      events.push("agent.lock");
      try {
        return await fn();
      } finally {
        events.push("agent.unlock");
      }
    }) as WatchCmdDeps["withAgentLock"],
    checkIdentity: vi.fn(async () => ({ ok: true as const })),
    buildPlan: vi.fn(async () => PLAN),
    runPlan,
    realpath: async (p) => p,
    peekAgent: async () => ({ state: "free" as const, message: "" }),
    agentHome: () => "/agent",
    out: () => undefined,
    ...over,
  };
  return { d, events, printed, questions, session, runPlan };
}

let log: ReturnType<typeof vi.spyOn>;
const logged = () => log.mock.calls.flat().join("\n");
beforeEach(() => {
  vol.reset();
  log = vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => log.mockRestore());

describe("watch review: the gate", () => {
  it("openTty throws → refuse, exit 1, nothing scanned or written", async () => {
    const t = setup([], {
      openTty: () => {
        throw new TtyUnavailableError(new Error("ENXIO"));
      },
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(logged()).toMatch(/needs a terminal/);
    expect(t.d.buildPlan).not.toHaveBeenCalled();
    expect(fs.existsSync("/wh")).toBe(false);
  });

  it.each(["script", "claude"])(
    "an ancestor `%s` → refuse before /dev/tty is opened",
    async (name) => {
      const t = setup([], {
        ancestry: async () => ({ ok: false as const, name }),
      });
      expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
      expect(logged()).toContain(`not under ${name}`);
      expect(t.d.openTty).not.toHaveBeenCalled();
    },
  );

  it("never reads answers from stdin: only the tty session prompts", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "cancel" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.d.prompt).not.toHaveBeenCalled();
    expect(t.session.prompt).toHaveBeenCalled();
    expect(t.session.close).toHaveBeenCalled();
  });

  it("a prompt timeout cancels: exit 1, nothing run", async () => {
    seedQueue([PLAN]);
    const t = setup([new PromptTimeoutError()]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.runPlan).not.toHaveBeenCalled();
    expect(t.printed.join("\n")).toMatch(/10 minutes/);
  });

  it("off macOS: review and defer say unsupported", async () => {
    const t = setup([], { platform: "win32" });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(await watchDeferCommand("x", {}, t.d)).toBe(1);
    expect(logged()).toMatch(/macOS-only/);
    expect(t.d.ancestry).not.toHaveBeenCalled();
  });
});

describe("watch review: approve and run", () => {
  it("Approve all ready + `y`: only ready items, locks taken after the last prompt, audit approve", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "y" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    const [, approved, allow] = t.runPlan.mock.calls[0];
    expect(approved).toEqual([{ key: READY.key, expectedTier: "safe" }]);
    expect(allow).toEqual([]);
    // agent.lock first, then queue.lock, and only after every prompt
    const ev = t.events;
    expect(ev.indexOf("agent.lock")).toBeGreaterThan(ev.lastIndexOf("prompt"));
    expect(ev.indexOf("queue.lock", ev.indexOf("agent.lock"))).toBeGreaterThan(
      ev.indexOf("agent.lock"),
    );
    expect(ev.slice(-3)).toEqual(["run", "queue.unlock", "agent.unlock"]);
    expect(auditLines()).toMatchObject([
      { type: "approve", planId: PLAN.planId, keys: [READY.key], by: "tty" },
    ]);
    expect(JSON.parse(queueBytes()!).plans).toEqual([]);
    expect(t.printed.join("\n")).toMatch(/Cleared 1 folders/);
  });

  it("the summary lists groups and the top items; unoffered folders are only counted", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "cancel" }]);
    await watchReviewCommand(undefined, {}, t.d);
    const out = t.printed.join("\n");
    expect(out).toMatch(
      /CHENDRIX: 30 GiB free, minimum 50 GiB\. Plan plan0001, made 1 h ago/,
    );
    expect(out).toMatch(/app-caches safe: 1 items/);
    expect(out).toMatch(/project-artifacts caution: 1 items.*needs a look/);
    expect(out).toMatch(/3 folders not offered/);
  });

  it("`n` at the ready-only confirm → exit 0, no lock, no audit", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "n" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.d.withAgentLock).not.toHaveBeenCalled();
    expect(auditLines()).toEqual([]);
  });

  it("a ticked caution item needs the drive name; trims, case-sensitive; allowManualIds = ticked manual ids only", async () => {
    seedQueue([PLAN]);
    const t = setup([
      { action: "pick" },
      {
        picked: [
          "g:app-caches safe",
          "g:project-artifacts caution",
          "g:agent-scratch manual",
        ],
      },
      { a: "chendrix" },
      { a: "  CHENDRIX " },
    ]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.questions[2].message).toMatch(
      /Type the drive name "CHENDRIX" to delete 3 items, 2 of them need-a-look/,
    );
    const [, approved, allow] = t.runPlan.mock.calls[0];
    expect(approved.map((a: ApprovedItem) => a.key).sort()).toEqual(
      [READY.key, CAUTION.key, MANUAL.key].sort(),
    );
    expect(allow).toEqual([MANUAL.categoryId]);
  });

  it("needs-look groups are never pre-ticked; ready groups are", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "pick" }, { picked: [] }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    const choices = t.questions[1].choices as {
      value: string;
      checked: boolean;
    }[];
    const checked = choices.filter((c) => c.checked).map((c) => c.value);
    expect(checked).toEqual(["g:app-caches safe"]);
  });

  it("the drive name compares after NFC normalisation", async () => {
    const plan = makePlan([CAUTION], {
      drive: { ...PLAN.drive, volumeName: "Café" },
    });
    seedQueue([plan]);
    const t = setup([
      { action: "pick" },
      { picked: ["g:project-artifacts caution"] },
      { a: "Café" },
    ]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.runPlan).toHaveBeenCalledTimes(1);
  });

  it("three wrong names → cancel, exit 1, nothing run or locked", async () => {
    seedQueue([PLAN]);
    const t = setup([
      { action: "pick" },
      { picked: ["g:project-artifacts caution"] },
      { a: "a" },
      { a: "b" },
      { a: "c" },
    ]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.d.withAgentLock).not.toHaveBeenCalled();
    expect(t.runPlan).not.toHaveBeenCalled();
  });

  it(`a group over ${MAX_PICK_ROWS} items shows its top ${MAX_PICK_ROWS} plus "rest of group"`, async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      item("tmp", `tmp-${String(i).padStart(2, "0")}`, "safe", 1 + i / 100),
    );
    seedQueue([makePlan(many)]);
    const t = setup([
      { action: "pick" },
      { picked: ["g:tmp safe", "x:tmp safe"] },
      { keys: [many[59].key, "\u0000rest"] },
      { a: "y" },
    ]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    const choices = t.questions[2].choices as { name: string }[];
    expect(choices).toHaveLength(MAX_PICK_ROWS + 1);
    expect(choices.at(-1)!.name).toBe("rest of group (10 items)");
    // biggest first: the top 50 are tmp-10..tmp-59; ticking one plus "rest" approves 11
    expect(t.runPlan.mock.calls[0][1]).toHaveLength(11);
  });

  it("Defer writes deferredUntil (tty) and a defer audit line, nothing runs", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "defer" }, { hours: 24 }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    const pl = JSON.parse(queueBytes()!).plans[0];
    expect(pl).toMatchObject({
      deferredUntil: new Date(NOW + 24 * 3600_000).toISOString(),
      deferredBy: "tty",
      cliDefersInARow: 0,
    });
    expect(auditLines()).toMatchObject([
      { type: "defer", planId: PLAN.planId, by: "tty" },
    ]);
    expect(t.runPlan).not.toHaveBeenCalled();
  });

  it("Cancel writes nothing", async () => {
    seedQueue([PLAN]);
    const before = queueBytes();
    const t = setup([{ action: "cancel" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(queueBytes()).toBe(before);
    expect(fs.existsSync(paths.audit)).toBe(false);
  });

  it("--dry-run with no plan: builds in memory, writes no queue.json and no audit.jsonl, takes no lock", async () => {
    const t = setup([{ action: "all" }, { a: "y" }]);
    expect(await watchReviewCommand(undefined, { dryRun: true }, t.d)).toBe(0);
    expect(t.d.buildPlan).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(paths.queue)).toBe(false);
    expect(fs.existsSync(paths.audit)).toBe(false);
    expect(t.d.queueAcquire).not.toHaveBeenCalled();
    expect(t.d.withAgentLock).not.toHaveBeenCalled();
    expect(t.runPlan).not.toHaveBeenCalled();
    expect(t.printed.join("\n")).toMatch(
      /would delete[\s\S]*app-caches-Foo[\s\S]*Nothing written/,
    );
  });

  it("--dry-run with a queued plan leaves queue.json byte-identical", async () => {
    seedQueue([PLAN]);
    const before = queueBytes();
    const t = setup([{ action: "all" }, { a: "y" }]);
    expect(await watchReviewCommand(undefined, { dryRun: true }, t.d)).toBe(0);
    expect(queueBytes()).toBe(before);
    expect(fs.existsSync(paths.audit)).toBe(false);
  });

  it("no plan and a low level-2 drive: scans it and queues the plan before showing it", async () => {
    const t = setup([{ action: "cancel" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.d.buildPlan).toHaveBeenCalledWith(
      expect.objectContaining({ uuid: "CHX", stDev: 20 }),
      expect.objectContaining({ id: "CHX", level: 2 }),
      expect.anything(),
      expect.anything(),
    );
    expect(JSON.parse(queueBytes()!).plans[0].planId).toBe(PLAN.planId);
  });

  it("a level-1 drive gets no plan: nothing to review", async () => {
    const t = setup([], { loadConfig: () => cfg(1) });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.d.buildPlan).not.toHaveBeenCalled();
    expect(t.printed.join("\n")).toMatch(/Nothing to review/);
  });

  it("the plan is gone once the locks are held → exit 1, nothing run", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "y" }], {
      withAgentLock: (async <T>(fn: () => Promise<T>) => {
        fs.writeFileSync(
          paths.queue,
          JSON.stringify({ version: 1, plans: [] }),
        );
        return fn();
      }) as WatchCmdDeps["withAgentLock"],
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.printed.join("\n")).toMatch(/plan changed/);
    expect(t.runPlan).not.toHaveBeenCalled();
    expect(auditLines()).toEqual([]);
  });

  it("agent.lock busy → names the holder, exit 1, nothing run", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "y" }], {
      withAgentLock: (async () => {
        throw new Error("agent busy: another squeaky run holds agent.lock");
      }) as WatchCmdDeps["withAgentLock"],
      peekAgent: async () => ({
        state: "busy" as const,
        message: "busy",
        holder: { runId: "run42", pid: 4242, processStart: "x" },
      }),
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(logged()).toMatch(/run run42 \(pid 4242\)/);
    expect(t.runPlan).not.toHaveBeenCalled();
  });

  it("drive identity changed → plan dropped, exit 1, nothing run", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "y" }], {
      checkIdentity: async () => ({ mismatch: "volume UUID changed" }),
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.runPlan).not.toHaveBeenCalled();
    expect(JSON.parse(queueBytes()!).plans).toEqual([]);
  });

  it("an aborted pass exits 1", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "y" }], {
      runPlan: async () => ({ ...RESULT, aborted: "paused by owner" }),
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.printed.join("\n")).toMatch(/Stopped: paused by owner/);
  });

  it("a cleaner excluded after the pick: the plan is dropped under the locks, nothing runs", async () => {
    seedQueue([PLAN]);
    let c = cfg();
    const t = setup([{ action: "all" }, { a: "y" }], {
      loadConfig: () => c,
      withAgentLock: (async <T>(fn: () => Promise<T>) => {
        c = {
          diskWatch: {
            enabled: true,
            volumes: [
              {
                id: "CHX",
                label: "CHENDRIX",
                thresholdGiB: 50,
                level: 2,
                excludeCleaners: ["app-caches"],
              },
            ],
          },
        } as unknown as UserConfig;
        return fn();
      }) as WatchCmdDeps["withAgentLock"],
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.printed.join("\n")).toMatch(/plan changed/);
    expect(t.runPlan).not.toHaveBeenCalled();
    expect(auditLines()).toEqual([]);
  });

  it("a queued plan for a drive now at level 1 is not offered", async () => {
    seedQueue([PLAN]);
    const t = setup([], { loadConfig: () => cfg(1) });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.printed.join("\n")).toMatch(/Nothing to review/);
    expect(t.runPlan).not.toHaveBeenCalled();
  });

  it("ready is derived from the tier, not the stored group: a forged manual item stays out of Approve all ready", async () => {
    const forged = { ...MANUAL, group: "ready" as const };
    seedQueue([makePlan([READY, forged])]);
    const t = setup([{ action: "all" }, { a: "y" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    const [, approved, allow] = t.runPlan.mock.calls[0];
    expect(approved).toEqual([{ key: READY.key, expectedTier: "safe" }]);
    expect(allow).toEqual([]);
  });

  it("a deferred plan is refused under the locks", async () => {
    seedQueue([
      makePlan([READY], {
        deferredUntil: new Date(NOW + 3600_000).toISOString(),
        deferredBy: "tty",
      }),
    ]);
    const t = setup([{ action: "all" }, { a: "y" }]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.runPlan).not.toHaveBeenCalled();
  });

  it("the drive name is case-sensitive: three wrong-case answers cancel", async () => {
    seedQueue([PLAN]);
    const t = setup([
      { action: "pick" },
      { picked: ["g:project-artifacts caution"] },
      { a: "chendrix" },
      { a: "chendrix" },
      { a: "chendrix" },
    ]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(1);
    expect(t.runPlan).not.toHaveBeenCalled();
  });

  it("a volume name with surrounding spaces matches its trimmed answer", async () => {
    seedQueue([
      makePlan([CAUTION], { drive: { ...PLAN.drive, volumeName: "Backup " } }),
    ]);
    const t = setup([
      { action: "pick" },
      { picked: ["g:project-artifacts caution"] },
      { a: "Backup" },
    ]);
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.runPlan).toHaveBeenCalledTimes(1);
  });

  it("shows exactly the top 15 items, then …N more", async () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      item("tmp", `tmp-${String(i).padStart(2, "0")}`, "safe", 1 + i / 100),
    );
    seedQueue([makePlan(many)]);
    const t = setup([{ action: "cancel" }]);
    await watchReviewCommand(undefined, {}, t.d);
    const rows = t.printed.filter((l) => /^ {4}safe tmp /.test(l));
    expect(rows).toHaveLength(15);
    expect(t.printed).toContain("    …5 more");
  });

  it("says who holds agent.lock while it waits", async () => {
    seedQueue([PLAN]);
    const t = setup([{ action: "all" }, { a: "y" }], {
      peekAgent: async () => ({
        state: "busy" as const,
        message: "busy",
        holder: { runId: "run42", pid: 4242, processStart: "x" },
      }),
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(t.printed.join("\n")).toMatch(
      /waiting for agent\.lock \(held by run run42/,
    );
  });

  it("a plan queued for the drive during the scan is kept; the fresh one is dropped", async () => {
    const other = makePlan([READY], { planId: "other001-1-0" });
    const t = setup([{ action: "cancel" }], {
      buildPlan: vi.fn(async () => {
        seedQueue([other]);
        return PLAN;
      }),
    });
    expect(await watchReviewCommand(undefined, {}, t.d)).toBe(0);
    expect(JSON.parse(queueBytes()!).plans.map((p: Plan) => p.planId)).toEqual([
      other.planId,
    ]);
    expect(t.printed.join("\n")).toMatch(/Plan other001/);
  });
});

describe("watch defer (no TTY)", () => {
  it("is capped at snoozeHours, refused as the third in a row (exit 3)", async () => {
    seedQueue([PLAN]);
    const t = setup([]);
    expect(await watchDeferCommand("plan0001", { for: "7d" }, t.d)).toBe(0);
    let pl = JSON.parse(queueBytes()!).plans[0];
    expect(pl.deferredUntil).toBe(new Date(NOW + 4 * 3600_000).toISOString());
    expect(pl).toMatchObject({ deferredBy: "cli", cliDefersInARow: 1 });
    expect(await watchDeferCommand(PLAN.planId, {}, t.d)).toBe(0);
    expect(await watchDeferCommand(PLAN.planId, {}, t.d)).toBe(3);
    expect(logged()).toMatch(/defer again from your own terminal/);
    pl = JSON.parse(queueBytes()!).plans[0];
    expect(pl.cliDefersInARow).toBe(2);
    expect(auditLines().map((e) => e.type)).toEqual(["defer", "defer"]);
  });

  it("an unknown plan id → exit 1", async () => {
    seedQueue([PLAN]);
    const t = setup([]);
    expect(await watchDeferCommand("nope", {}, t.d)).toBe(1);
  });
});
