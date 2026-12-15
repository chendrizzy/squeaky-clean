import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { vol } from "memfs";
import {
  decide,
  estimateClause,
  inQuietHours,
  noticeText,
  runCheck,
  type CheckDeps,
  type DecideInput,
} from "../../watch/check";
import { parseDiskWatch } from "../../watch/config";
import { watchPaths } from "../../watch/home";
import {
  emptyState,
  readPause,
  readState,
  writePause,
  type DriveState,
} from "../../watch/state";
import { DATA, GiB, fakeWorld, memStore } from "./fakes";
import type { Plan, Queue } from "../../watch/types";

const NOON = new Date(2026, 11, 15, 12, 0).getTime();
const at = (h: number, m = 0) => new Date(2026, 11, 15, h, m).getTime();
const H = 3_600_000;

const cfgOf = (raw: Record<string, unknown> = {}) => {
  const r = parseDiskWatch({
    enabled: true,
    notifier: "osascript",
    volumes: [{ id: "INT", label: "Macintosh HD", thresholdGiB: 15 }],
    ...raw,
  });
  if (!r.ok) throw new Error(r.error);
  return r.config;
};
const intMount = (free: number | null) => ({
  mounted: [
    {
      mount: DATA,
      dev: 10,
      uuid: "INT",
      volumeName: "Macintosh HD",
      containerRef: "disk3",
      internal: true,
      totalBytes: 460 * GiB,
      fsType: "apfs",
    },
  ],
  free: { [DATA]: free },
});
const input = (
  over: Partial<DecideInput> = {},
  free: number | null = 4 * GiB,
): DecideInput => ({
  cfg: cfgOf(),
  prev: emptyState(),
  unknownMounts: [],
  stamps: {},
  now: NOON,
  uptimeSec: 3600,
  ...intMount(free),
  ...over,
});
const prevWith = (d: Partial<DriveState>) => {
  const s = emptyState();
  s.drives.INT = { ...decide(input()).drives.INT, ...d };
  return s;
};

describe("decide (pure)", () => {
  it("hysteresis: low below the minimum, ok only above minimum + rearm margin", () => {
    const low = decide(input({}, 14 * GiB));
    expect(low.drives.INT.status).toBe("low");
    const prev = { ...emptyState(), drives: low.drives };
    expect(decide(input({ prev }, 16 * GiB)).drives.INT.status).toBe("low"); // < 16.5
    expect(decide(input({ prev }, 17 * GiB)).drives.INT.status).toBe("ok");
    expect(decide(input({}, 16 * GiB)).drives.INT.status).toBe("ok"); // was ok: stays ok
  });

  it("renotify window: not within 24 h, again after it", () => {
    const prev = prevWith({
      status: "low",
      lastNotifiedAt: new Date(NOON - H).toISOString(),
    });
    expect(decide(input({ prev })).notify).toEqual([]);
    const old = prevWith({
      status: "low",
      lastNotifiedAt: new Date(NOON - 25 * H).toISOString(),
    });
    expect(decide(input({ prev: old })).notify).toEqual(["INT"]);
    // a stamp mtime counts as well (max of the two)
    expect(
      decide(input({ prev: old, stamps: { INT: NOON - H } })).notify,
    ).toEqual([]);
  });

  it("lastNotifiedAt in the future → treated as never", () => {
    const prev = prevWith({
      status: "low",
      lastNotifiedAt: new Date(NOON + 5 * H).toISOString(),
    });
    expect(decide(input({ prev, stamps: { INT: NOON + H } })).notify).toEqual([
      "INT",
    ]);
  });

  it("quiet hours, incl. midnight wrap; the held banner goes after them", () => {
    const q = { start: "23:00", end: "08:00" };
    expect(inQuietHours(q, at(23, 30))).toBe(true);
    expect(inQuietHours(q, at(2))).toBe(true);
    expect(inQuietHours(q, at(7, 59))).toBe(true);
    expect(inQuietHours(q, at(8))).toBe(false);
    expect(inQuietHours({ start: "12:00", end: "13:00" }, at(12, 30))).toBe(
      true,
    );
    expect(inQuietHours({ start: "12:00", end: "13:00" }, at(13, 30))).toBe(
      false,
    );
    expect(inQuietHours(null, at(2))).toBe(false);
    expect(decide(input({ now: at(2) })).notify).toEqual([]);
    expect(decide(input({ now: at(8, 5) })).notify).toEqual(["INT"]);
  });

  it("boot grace, level 0, notify off: silent", () => {
    expect(decide(input({ uptimeSec: 300 })).notify).toEqual([]);
    expect(
      decide(
        input({
          cfg: cfgOf({ volumes: [{ id: "INT", thresholdGiB: 15, level: 0 }] }),
        }),
      ).notify,
    ).toEqual([]);
    expect(decide(input({ cfg: cfgOf({ notify: "off" }) })).notify).toEqual([]);
  });

  it("unknown and offline never alert and never change low/ok", () => {
    const prev = prevWith({ status: "low" });
    const unknown = decide(input({ prev }, null));
    expect(unknown.notify).toEqual([]);
    expect(unknown.drives.INT).toMatchObject({
      status: "low",
      presence: "unknown",
    });
    const offline = decide(input({ prev, mounted: [], free: {} }));
    expect(offline.notify).toEqual([]);
    expect(offline.drives.INT).toMatchObject({
      status: "low",
      presence: "offline",
    });
  });
});

describe("notification text", () => {
  const d = (over: Partial<DriveState> = {}) => ({
    ...decide(input()).drives.INT,
    ...over,
  });
  it("estimate templates: with age, partial, under 1 GiB, none", () => {
    const old = new Date(NOON - 3 * 24 * H).toISOString();
    expect(
      estimateClause({ bytes: 9 * GiB, measuredAt: old, partial: false }, NOON),
    ).toBe("About 9.0 GiB can be cleared (measured 3 days ago).");
    expect(
      estimateClause(
        {
          bytes: 2 * GiB,
          measuredAt: new Date(NOON - 5 * H).toISOString(),
          partial: true,
        },
        NOON,
      ),
    ).toBe("At least 2.0 GiB can be cleared (partial scan, measured 5 h ago).");
    expect(
      estimateClause(
        { bytes: 0.5 * GiB, measuredAt: old, partial: false },
        NOON,
      ),
    ).toMatch(/^Nothing safe to free automatically/);
    expect(estimateClause(null, NOON)).toMatch(/squeaky watch check/);
  });

  it("a renamed drive is shown by its current name, label in brackets", () => {
    const t = noticeText(d({ volumeName: "Work" }), "CHENDRIX", NOON);
    expect(t).toMatch(
      /^Work \[CHENDRIX\] has 4\.0 GiB free \(minimum 15 GiB\)\. /,
    );
    expect(t).toMatch(/Run: squeaky watch status$/);
    expect(noticeText(d(), "Macintosh HD", NOON)).toMatch(/^Macintosh HD has/);
  });
});

describe("runCheck", () => {
  function setup(opts: { free?: number; cfg?: Record<string, unknown> } = {}) {
    const world = fakeWorld([
      {
        mount: DATA,
        dev: 10,
        uuid: "INT",
        container: "disk3",
        free: opts.free ?? 4 * GiB,
        total: 460 * GiB,
      },
    ]);
    const mem = memStore();
    const clock = { t: NOON };
    const post = vi.fn(async () => ({ ok: true as const }));
    const deps: CheckDeps = {
      now: () => clock.t,
      uptimeSec: () => 3600,
      env: {},
      platform: "darwin",
      paths: watchPaths("/w"),
      loadConfig: () => ({
        diskWatch: {
          enabled: true,
          notifier: "osascript",
          volumes: [{ id: "INT", thresholdGiB: 15 }],
          ...opts.cfg,
        },
      }),
      volumes: world.deps,
      post,
      store: mem.store,
      stderr: vi.fn(),
    };
    return { deps, mem, clock, post, world };
  }
  const bg = { background: true, dryRun: false };

  it("stops early off darwin, with SQUEAKY_WATCH_OFF, when paused or disabled", async () => {
    const a = setup();
    expect((await runCheck(bg, { ...a.deps, platform: "linux" })).skipped).toBe(
      "platform",
    );
    expect(
      (await runCheck(bg, { ...a.deps, env: { SQUEAKY_WATCH_OFF: "1" } }))
        .skipped,
    ).toBe("off");
    a.mem.s.pause = { until: null, by: "cli" };
    expect((await runCheck(bg, a.deps)).skipped).toBe("paused");
    const b = setup({ cfg: { enabled: false } });
    expect((await runCheck(bg, b.deps)).skipped).toBe("disabled");
    expect(a.post).not.toHaveBeenCalled();
    expect(a.mem.s.writes + b.mem.s.writes).toBe(0);
  });

  it("a low drive posts once with the saved backend, then waits out the renotify window", async () => {
    const a = setup();
    const r = await runCheck(bg, a.deps);
    expect(r.notices).toMatchObject([{ id: "INT", posted: true }]);
    expect(a.post).toHaveBeenCalledWith(
      expect.objectContaining({
        group: "com.squeaky-clean.watch.INT",
        message: expect.stringMatching(/^Macintosh HD has 4\.0 GiB free/),
      }),
      "osascript",
    );
    a.clock.t += 5 * 60_000;
    await runCheck(bg, a.deps);
    expect(a.post).toHaveBeenCalledTimes(1);
  });

  it("background never calls the scanner; a foreground check does", async () => {
    const a = setup();
    const scan = vi.fn(async () => {
      throw new Error("background must never scan");
    });
    await runCheck(bg, { ...a.deps, scan });
    expect(scan).not.toHaveBeenCalled();
    const fg = vi.fn(async () => ({ INT: { bytes: 9 * GiB, partial: false } }));
    const b = setup();
    const r = await runCheck(
      { background: false, dryRun: false },
      { ...b.deps, scan: fg },
    );
    expect(fg).toHaveBeenCalledWith([
      expect.objectContaining({ uuid: "INT", mount: DATA }),
    ]);
    expect(r.notices[0].message).toMatch(
      /About 9\.0 GiB can be cleared \(measured 1 min ago\)/,
    );
  });

  it("noNotify (status) saves state and the estimate but posts nothing and keeps the throttle", async () => {
    const a = setup();
    const scan = vi.fn(async () => ({
      INT: { bytes: 9 * GiB, partial: false },
    }));
    const r = await runCheck(
      { background: false, dryRun: false, noNotify: true },
      { ...a.deps, scan },
    );
    expect(r.notices).toMatchObject([{ id: "INT", posted: false }]);
    expect(a.post).not.toHaveBeenCalled();
    expect(a.mem.s.state?.drives.INT.estimate?.bytes).toBe(9 * GiB);
    expect(a.mem.s.state?.drives.INT.lastNotifiedAt).toBeNull();
    expect(Object.keys(a.mem.s.stamps)).toEqual([]);
    // the next background tick still posts
    await runCheck(bg, a.deps);
    expect(a.post).toHaveBeenCalledTimes(1);
  });

  it("--dry-run writes nothing and notifies nothing", async () => {
    const a = setup();
    const r = await runCheck({ background: true, dryRun: true }, a.deps);
    expect(r.notices).toMatchObject([{ id: "INT", posted: false }]);
    expect(a.post).not.toHaveBeenCalled();
    expect(a.mem.s.writes).toBe(0);
    expect(a.mem.s.events).toEqual([]);
    expect(Object.keys(a.mem.s.stamps)).toEqual([]);
  });

  it("(a) state write ENOSPC → stamp utimes'd, posted once, next tick does not post again", async () => {
    const a = setup();
    a.mem.s.failWrite = "ENOSPC";
    await runCheck(bg, a.deps);
    expect(a.mem.s.stamps.INT).toBe(NOON);
    expect(a.post).toHaveBeenCalledTimes(1);
    a.clock.t += 5 * 60_000;
    await runCheck(bg, a.deps);
    expect(a.post).toHaveBeenCalledTimes(1);
  });

  it("(b) unwritable state + invalid config → at most one notice", async () => {
    const a = setup();
    a.mem.s.state = { ...emptyState(), lastNotifier: "osascript" };
    a.mem.s.failWrite = "EACCES";
    const deps = {
      ...a.deps,
      loadConfig: () => {
        throw new Error("corrupt");
      },
    };
    for (let i = 0; i < 4; i++) {
      await runCheck(bg, deps);
      a.clock.t += 5 * 60_000;
    }
    expect(a.post).toHaveBeenCalledTimes(1);
    expect(a.post).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "squeaky watch: config invalid, run squeaky watch doctor",
      }),
      "osascript",
    );
  });

  it("(c) state write and utimes both fail → no notification", async () => {
    const a = setup();
    a.mem.s.failWrite = "ENOSPC";
    a.mem.s.failStamp = true;
    const r = await runCheck(bg, a.deps);
    expect(a.post).not.toHaveBeenCalled();
    expect(r.notices[0].posted).toBe(false);
    expect(a.deps.stderr).toHaveBeenCalledWith(
      expect.stringMatching(/nothing posted/),
    );
  });

  it("a stale foreground state overwrite does not repeat the banner (the stamp survives)", async () => {
    const a = setup();
    await runCheck(bg, a.deps);
    expect(a.post).toHaveBeenCalledTimes(1);
    a.mem.s.state!.drives.INT.lastNotifiedAt = null; // foreground run wrote its old read
    a.clock.t += 5 * 60_000;
    await runCheck(bg, a.deps);
    expect(a.post).toHaveBeenCalledTimes(1);
  });

  it("deadline: a hung statfs still ends with exit 0", async () => {
    const a = setup();
    a.world.find(DATA)!.free = "hang";
    a.world.deps.fsTimeoutMs = 60_000;
    const exited = new Promise<number>((res) => {
      void runCheck(bg, { ...a.deps, deadlineMs: 30, exit: res });
    });
    expect(await exited).toBe(0);
    expect(a.deps.stderr).toHaveBeenCalledWith("watch: tick deadline");
  });

  it("events only on change", async () => {
    const a = setup();
    await runCheck(bg, a.deps);
    const types = a.mem.s.events.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(["state", "drive-identity", "notify"]),
    );
    const n = a.mem.s.events.length;
    a.clock.t += 5 * 60_000;
    await runCheck(bg, a.deps);
    expect(a.mem.s.events.length).toBe(n);
  });

  it("notifier failure is recorded once and nothing else is tried", async () => {
    const a = setup();
    a.post.mockResolvedValue({ ok: false, error: "exit 1" } as never);
    const r = await runCheck(bg, a.deps);
    expect(r.notices[0]).toMatchObject({ posted: false, error: "exit 1" });
    expect(a.mem.s.state?.notifierFailing).toBe(true);
    expect(a.post).toHaveBeenCalledTimes(1);
  });

  it("foreground estimate: partial → 1 h backoff; busy → skipped, no backoff; failure → backoff, not retried within it", async () => {
    const a = setup();
    const fg = { background: false, dryRun: false };
    await runCheck(fg, {
      ...a.deps,
      scan: async () => ({ INT: { skipped: "agent busy" } }),
    });
    expect(a.mem.s.state?.drives.INT.scanBackoffUntil).toBeNull();
    const failing = vi.fn(async () => {
      throw new Error("boom");
    });
    await runCheck(fg, { ...a.deps, scan: failing });
    expect(a.mem.s.state?.drives.INT.scanBackoffUntil).toBe(
      new Date(NOON + H).toISOString(),
    );
    a.clock.t += 30 * 60_000;
    await runCheck(fg, { ...a.deps, scan: failing });
    expect(failing).toHaveBeenCalledTimes(1);
    a.clock.t += 31 * 60_000;
    await runCheck(fg, {
      ...a.deps,
      scan: async () => ({ INT: { bytes: 2 * GiB, partial: true } }),
    });
    expect(a.mem.s.state?.drives.INT.estimate).toMatchObject({
      bytes: 2 * GiB,
      partial: true,
    });
    expect(a.mem.s.state?.drives.INT.scanBackoffUntil).not.toBeNull();
  });
});

describe("state files (memfs)", () => {
  const p = watchPaths("/w");
  beforeEach(() => {
    vol.reset();
    vol.mkdirSync("/w", { recursive: true });
  });

  it("a corrupt state is renamed and rebuilt empty (not in dry-run)", async () => {
    fs.writeFileSync(p.state, "{bad");
    expect(await readState(p, { dryRun: true, now: 1 })).toEqual(emptyState());
    expect(fs.existsSync(p.state)).toBe(true);
    expect(await readState(p, { now: 7 })).toEqual(emptyState());
    expect(fs.existsSync(p.state)).toBe(false);
    expect(fs.existsSync(`${p.state}.corrupt-7`)).toBe(true);
  });

  it("pause: active, expired, until resume, unparseable counts as paused", async () => {
    expect(await readPause(p, NOON)).toBeNull();
    await writePause(p, new Date(NOON + H).toISOString());
    expect(await readPause(p, NOON)).not.toBeNull();
    expect(await readPause(p, NOON + 2 * H)).toBeNull();
    await writePause(p, null);
    expect(await readPause(p, NOON + 100 * H)).toMatchObject({ until: null });
    fs.writeFileSync(p.paused, "garbage");
    expect(await readPause(p, NOON)).not.toBeNull();
  });
});

/** the real file: fs is memfs in the mocked suite */
async function checkSource(): Promise<string> {
  const real = await vi.importActual<typeof import("fs")>("fs");
  return real.readFileSync(
    path.join(__dirname, "../../watch/check.ts"),
    "utf8",
  );
}

describe("P4: level 2, deferral, minUsefulGiB", () => {
  const lvl = (...levels: number[]) =>
    cfgOf({
      volumes: levels.map((level, i) => ({
        id: i === 0 ? "INT" : `M${i}`,
        thresholdGiB: 15,
        level,
      })),
    });
  const plan = (over: Partial<Plan> = {}, uuid = "INT"): Plan => ({
    planId: "p1",
    createdAt: new Date(NOON - H).toISOString(),
    expiresAt: new Date(NOON + 23 * H).toISOString(),
    drive: {
      uuid,
      volumeName: "x",
      mount: DATA,
      mountRealpath: DATA,
      stDev: 10,
      containerRef: "disk3",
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
    ...over,
  });
  const q = (...plans: Plan[]): Queue => ({ version: 1, plans });
  const old = (p: Partial<DriveState> = {}) =>
    prevWith({
      status: "low",
      lastNotifiedAt: new Date(NOON - 25 * H).toISOString(),
      ...p,
    });

  it("a plan deferred (tty or cli) mutes the banner until deferredUntil, past renotifyHours", () => {
    for (const deferredBy of ["tty", "cli"] as const) {
      const queue = q(
        plan({ deferredBy, deferredUntil: new Date(NOON + H).toISOString() }),
      );
      expect(decide(input({ prev: old(), queue })).notify).toEqual([]);
      // after deferredUntil the P3 rule applies again
      const past = q(
        plan({ deferredBy, deferredUntil: new Date(NOON - H).toISOString() }),
      );
      expect(decide(input({ prev: old(), queue: past })).notify).toEqual([
        "INT",
      ]);
    }
  });

  it("an expired plan's deferral and an undeferred plan do not mute", () => {
    const expired = plan({
      expiresAt: new Date(NOON - 1).toISOString(),
      deferredUntil: new Date(NOON + H).toISOString(),
    });
    expect(decide(input({ prev: old(), queue: q(expired) })).notify).toEqual([
      "INT",
    ]);
    expect(decide(input({ prev: old(), queue: q(plan()) })).notify).toEqual([
      "INT",
    ]);
  });

  it("a deferral on another drive does not mute this one", () => {
    const other = plan(
      { deferredUntil: new Date(NOON + H).toISOString(), deferredBy: "tty" },
      "OTHER",
    );
    expect(decide(input({ prev: old(), queue: q(other) })).notify).toEqual([
      "INT",
    ]);
  });

  it("closing words: level 2 and a mixed 1 + 2 group say review; level 1 says status", () => {
    const run = (cfg: ReturnType<typeof cfgOf>) => decide(input({ cfg }));
    expect(run(lvl(1)).review).toEqual([]);
    expect(run(lvl(2)).review).toEqual(["INT"]);
    // two volumes on one container: group level is the lowest non-zero, words follow "any is 2"
    const mixed = cfgOf({
      volumes: [
        { id: "INT", thresholdGiB: 15, level: 1 },
        { id: "M1", thresholdGiB: 15, level: 2 },
      ],
    });
    const mounted = [
      { ...intMount(4 * GiB).mounted[0] },
      { ...intMount(4 * GiB).mounted[0], uuid: "M1", mount: "/m1", dev: 11 },
    ];
    const d = decide(
      input({ cfg: mixed, mounted, free: { [DATA]: 4 * GiB, "/m1": 4 * GiB } }),
    );
    expect(d.notify).toEqual(["INT"]);
    expect(d.review).toEqual(["INT"]);
    const t = (review: boolean) =>
      noticeText(d.drives.INT, undefined, NOON, { review });
    expect(t(true)).toMatch(/Run: squeaky watch review$/);
    expect(t(false)).toMatch(/Run: squeaky watch status$/);
    expect(noticeText(d.drives.INT, undefined, NOON)).toMatch(/watch status$/);
  });

  it("minUsefulGiB replaces the 1 GiB constant in the estimate clause", () => {
    const e = {
      bytes: 3 * GiB,
      measuredAt: new Date(NOON).toISOString(),
      partial: false,
    };
    expect(estimateClause(e, NOON)).toMatch(/^About 3\.0 GiB/);
    expect(estimateClause(e, NOON, 5 * GiB)).toMatch(/^Nothing safe/);
    const d = decide(input()).drives.INT;
    expect(
      noticeText({ ...d, estimate: e }, undefined, NOON, { minUsefulGiB: 5 }),
    ).toMatch(/Nothing safe to free/);
    expect(
      noticeText({ ...d, estimate: e }, undefined, NOON, { minUsefulGiB: 2 }),
    ).toMatch(/About 3\.0 GiB/);
  });

  describe("runCheck", () => {
    function setup(
      queue: () => Promise<Queue>,
      volumes = [{ id: "INT", thresholdGiB: 15, level: 2 }],
    ) {
      const world = fakeWorld([
        {
          mount: DATA,
          dev: 10,
          uuid: "INT",
          container: "disk3",
          free: 4 * GiB,
          total: 460 * GiB,
        },
      ]);
      const mem = memStore();
      const post = vi.fn(async () => ({ ok: true as const }));
      const readQueue = vi.fn(queue);
      const deps: CheckDeps = {
        now: () => NOON,
        uptimeSec: () => 3600,
        env: {},
        platform: "darwin",
        paths: watchPaths("/w"),
        loadConfig: () => ({
          diskWatch: { enabled: true, notifier: "osascript", volumes },
        }),
        volumes: world.deps,
        post,
        store: mem.store,
        readQueue,
        stderr: vi.fn(),
      };
      return { deps, post, readQueue };
    }
    const bg = { background: true, dryRun: false };

    it("level 2: the banner ends with 'Run: squeaky watch review'", async () => {
      const a = setup(async () => q());
      await runCheck(bg, a.deps);
      expect(a.post).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringMatching(/Run: squeaky watch review$/),
        }),
        "osascript",
      );
    });

    it("a deferred plan in the queue suppresses the banner", async () => {
      const a = setup(async () =>
        q(
          plan({
            deferredBy: "tty",
            deferredUntil: new Date(NOON + H).toISOString(),
          }),
        ),
      );
      const r = await runCheck(bg, a.deps);
      expect(r.notices).toEqual([]);
      expect(a.post).not.toHaveBeenCalled();
    });

    it("an unreadable queue is no plan: no crash, banner still posts", async () => {
      const a = setup(async () => {
        throw new Error("EIO");
      });
      const r = await runCheck(bg, a.deps);
      expect(r.notices).toMatchObject([{ id: "INT", posted: true }]);
      const b = setup(async () => null as unknown as Queue);
      expect((await runCheck(bg, b.deps)).notices).toHaveLength(1);
    });

    it("the background tick only reads the queue: the reader gets the queue path and nothing in check.ts writes it", async () => {
      const a = setup(async () => q(plan()));
      await runCheck(bg, a.deps);
      expect(a.readQueue).toHaveBeenCalledWith(a.deps.paths);
      const src = await checkSource();
      expect(src).not.toMatch(/paths\.queue[^\n]*(write|rename|unlink|open)/i);
      expect(src).not.toMatch(
        /(writeFile|rename|unlink|appendFile)\([^)]*queue/i,
      );
    });
  });

  it("check.ts imports no proposal, cleaners or execute module (static or lazy)", async () => {
    const src = await checkSource();
    expect(src).not.toMatch(/["'`]\.\/proposal["'`]/);
    expect(src).not.toMatch(/["'`]\.\.\/cleaners["'`\/]/);
    expect(src).not.toMatch(/["'`]\.\/execute["'`]/);
  });
});
