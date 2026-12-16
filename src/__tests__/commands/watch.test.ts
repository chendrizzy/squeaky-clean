import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fs from "fs";
import { vol } from "memfs";
import {
  UNSUPPORTED,
  watchCheckCommand,
  watchInstallCommand,
  watchPauseCommand,
  watchResumeCommand,
  watchSetupCommand,
  watchStatusCommand,
  type WatchCmdDeps,
} from "../../commands/watch";
import { watchPaths } from "../../watch/home";
import type { LaunchdDeps } from "../../watch/launchd";
import type { UserConfig } from "../../types";
import { DATA, GiB, fakeWorld } from "../watch/fakes";

// memfs (src/test/setup.ts) backs fs; volumes, launchctl, notifier and the scanner are fakes.
const NOW = new Date(2026, 11, 15, 12, 0).getTime();
const paths = watchPaths("/wh");

function world() {
  return fakeWorld([
    {
      mount: DATA,
      dev: 10,
      uuid: "INT",
      container: "disk3",
      total: 460 * GiB,
      free: 4 * GiB,
    },
    {
      mount: "/Volumes/CHENDRIX",
      dev: 20,
      uuid: "CHX",
      total: 2000 * GiB,
      free: 462 * GiB,
    },
    {
      mount: "/Volumes/BOLT",
      dev: 30,
      uuid: "BLT",
      total: 4000 * GiB,
      free: 212 * GiB,
    },
    {
      mount: "/Volumes/Other",
      dev: 40,
      uuid: "OTH",
      total: 100 * GiB,
      free: 50 * GiB,
    },
  ]);
}

function deps(over: Partial<WatchCmdDeps> = {}) {
  const lines: string[] = [];
  const saved: unknown[] = [];
  const noLaunchd = () => {
    throw new Error("launchd must not be touched");
  };
  const d: Partial<WatchCmdDeps> = {
    platform: "darwin",
    now: () => NOW,
    uptimeSec: () => 3600,
    paths,
    volumes: world().deps,
    loadConfig: () => ({}) as UserConfig,
    saveDiskWatch: (dw) => void saved.push(dw),
    scan: async () => {
      throw new Error("scan must not run");
    },
    launchd: noLaunchd,
    prompt: vi.fn(async () => {
      throw new Error("no prompt expected");
    }) as unknown as WatchCmdDeps["prompt"],
    notifierAvailable: async () => true,
    testBanner: vi.fn(async () => ({ ok: true })),
    runtime: () => ({
      execPath: "/opt/homebrew/Cellar/node/23.1.0/bin/node",
      cliPath:
        "/opt/homebrew/Cellar/squeaky-clean/0.6.13/libexec/lib/node_modules/squeaky-clean/dist/cli.js",
    }),
    isInternal: async () => true,
    out: (l) => void lines.push(l),
    ...over,
  };
  return { d, lines, saved };
}

beforeEach(() => vol.reset());

describe("watch setup", () => {
  it("--yes --drive X=12 --no-install writes the expected diskWatch with the owner's pre-fills", async () => {
    const t = deps();
    expect(
      await watchSetupCommand(
        { yes: true, drive: ["Macintosh HD=12"], install: false },
        t.d,
      ),
    ).toBe(0);
    expect(t.saved.length).toBeGreaterThan(0);
    expect(t.saved[0]).toMatchObject({
      enabled: true,
      notify: "banner",
      quietHours: { start: "23:00", end: "08:00" },
      volumes: [
        { id: "INT", label: "Macintosh HD", thresholdGiB: 12, level: 1 },
        { id: "CHX", label: "CHENDRIX", thresholdGiB: 50, level: 1 },
        { id: "BLT", label: "BOLT", thresholdGiB: 100, level: 1 },
        // any other drive: clamp(5% of 100 GiB, 10, 50)
        { id: "OTH", label: "Other", thresholdGiB: 10, level: 1 },
      ],
    });
    // --yes never guesses the notifier: it needs the owner's "Did you see it?"
    expect(t.saved[0]).not.toHaveProperty("notifier");
    expect(t.d.testBanner).not.toHaveBeenCalled();
    // watch home and stamps created; one setup event
    expect(fs.existsSync("/wh/stamps/INT")).toBe(true);
    expect(fs.readFileSync(paths.events, "utf8")).toMatch(/"type":"setup"/);
  });

  it("interactive: chosen drives, typed minimums, notifier saved only after it was seen", async () => {
    const answers = [
      { drives: ["INT", "BLT"] },
      { gib: 15 },
      { gib: 100 },
      { level: 2 },
      { notify: "banner" },
      { seen: false }, // terminal-notifier banner not seen
      { seen: true }, // osascript seen
      { ok: true },
    ];
    const prompt = vi.fn(async () => answers.shift());
    const scan = vi.fn(async () => ({
      INT: { bytes: 9 * GiB, partial: false },
    }));
    const t = deps({
      prompt: prompt as unknown as WatchCmdDeps["prompt"],
      scan,
      loadConfig: () => ({ diskWatch: t.saved.at(-1) }) as UserConfig,
    });
    expect(await watchSetupCommand({ install: false }, t.d)).toBe(0);
    expect(t.d.testBanner).toHaveBeenNthCalledWith(1, "terminal-notifier");
    expect(t.d.testBanner).toHaveBeenNthCalledWith(2, "osascript");
    expect(t.saved[0]).toMatchObject({
      notify: "banner",
      notifier: "osascript",
      volumes: [
        { id: "INT", thresholdGiB: 15 },
        { id: "BLT", thresholdGiB: 100 },
      ],
    });
    // the first estimate: a foreground scan of the low drive only, stored in state
    expect(scan).toHaveBeenCalledWith([
      expect.objectContaining({ uuid: "INT" }),
    ]);
    const state = JSON.parse(fs.readFileSync(paths.state, "utf8"));
    expect(state.drives.INT.estimate.bytes).toBe(9 * GiB);
    expect(state.drives.INT.lastNotifiedAt).toBeNull();
  });

  it("neither banner seen → notify off", async () => {
    const answers = [
      { drives: ["INT"] },
      { gib: 15 },
      { level: 2 },
      { notify: "banner" },
      { seen: false },
      { seen: false },
      { ok: true },
    ];
    const t = deps({
      prompt: vi.fn(async () =>
        answers.shift(),
      ) as unknown as WatchCmdDeps["prompt"],
      scan: async () => ({}),
    });
    await watchSetupCommand({ install: false }, t.d);
    expect(t.saved[0]).toMatchObject({ notify: "off" });
    expect(t.saved[0]).not.toHaveProperty("notifier");
  });

  it.each([
    [{ exclude: ["BOLT:docker"] }, /--exclude/],
    [{ level: "3" }, /--level/],
    [{ drive: ["Nope=5"] }, /no drive "Nope"/],
    [{ quietHours: "late" }, /--quiet-hours/],
  ])("rejects %j and saves nothing", async (opts, err) => {
    const t = deps();
    await expect(
      watchSetupCommand({ yes: true, install: false, ...opts }, t.d),
    ).rejects.toThrow(err);
    expect(t.saved).toEqual([]);
  });

  it("--level 2 is accepted and saved", async () => {
    const t = deps();
    expect(
      await watchSetupCommand({ yes: true, level: "2", install: false }, t.d),
    ).toBe(0);
    const vols = (t.saved[0] as { volumes: { level: number }[] }).volumes;
    expect(vols.every((v) => v.level === 2)).toBe(true);
  });

  it("wizard: new drives default to 'Ask first' (level 2); a configured drive keeps its level", async () => {
    const prev = {
      enabled: true,
      volumes: [{ id: "BLT", label: "BOLT", thresholdGiB: 100, level: 1 }],
    };
    const answers = [
      { drives: ["INT", "BLT"] },
      { gib: 15 },
      { gib: 100 },
      { level: 2 },
      { notify: "off" },
      { ok: true },
    ];
    const prompt = vi.fn(async (q: { name: string; default?: unknown }[]) => {
      if (q[0].name === "level") expect(q[0].default).toBe(0); // first choice: Ask first
      return answers.shift();
    });
    const t = deps({
      prompt: prompt as unknown as WatchCmdDeps["prompt"],
      scan: async () => ({}),
      loadConfig: () =>
        ({ diskWatch: t.saved.at(-1) ?? prev }) as unknown as UserConfig,
    });
    expect(await watchSetupCommand({ install: false }, t.d)).toBe(0);
    expect(t.saved[0]).toMatchObject({
      volumes: [
        { id: "INT", level: 2 },
        { id: "BLT", level: 1 },
      ],
    });
  });

  it("refuses when the existing diskWatch block is invalid", async () => {
    const t = deps({
      loadConfig: () =>
        ({ diskWatch: { level: 3, volumes: "x" } }) as unknown as UserConfig,
    });
    await expect(
      watchSetupCommand({ yes: true, install: false }, t.d),
    ).rejects.toThrow(/diskWatch/);
    expect(t.saved).toEqual([]);
  });

  it("installs through injected launchctl/plutil only, in bootout → bootstrap → print order", async () => {
    const calls: string[][] = [];
    const ld: LaunchdDeps = {
      launchctl: async (a) => {
        calls.push(a);
        return {
          code: a[0] === "bootout" ? 3 : 0,
          stdout: "last exit code = (never exited)",
          stderr: "",
        };
      },
      plutil: async () => ({ code: 0, stdout: "", stderr: "" }),
      agentsDir: "/la",
      logsDir: "/logs",
      uid: 501,
      sleep: async () => undefined,
    };
    const t = deps({ launchd: () => ld });
    await watchSetupCommand({ yes: true }, t.d);
    expect(calls.map((c) => c[0])).toEqual(
      expect.arrayContaining(["bootout", "bootstrap"]),
    );
    expect(calls.findIndex((c) => c[0] === "bootout")).toBeLessThan(
      calls.findIndex((c) => c[0] === "bootstrap"),
    );
    const xml = fs.readFileSync("/la/com.squeaky-clean.watch.plist", "utf8");
    expect(xml).toContain("<string>/opt/homebrew/opt/node/bin/node</string>");
    expect(xml).toContain("/opt/homebrew/opt/squeaky-clean/libexec");
    expect(fs.existsSync("/logs")).toBe(true);
  });
});

describe("watch setup with --config", () => {
  it("bakes the custom config path into the installed plist argv", async () => {
    const ld: LaunchdDeps = {
      launchctl: async (a) => ({
        code: a[0] === "bootout" ? 3 : 0,
        stdout: "last exit code = (never exited)",
        stderr: "",
      }),
      plutil: async () => ({ code: 0, stdout: "", stderr: "" }),
      agentsDir: "/la",
      logsDir: "/logs",
      uid: 501,
      sleep: async () => undefined,
    };
    const t = deps({
      launchd: () => ld,
      customConfigPath: () => "/cfg/my.json",
    });
    await watchSetupCommand({ yes: true }, t.d);
    const xml = fs.readFileSync("/la/com.squeaky-clean.watch.plist", "utf8");
    expect(xml).toMatch(
      /<string>--config<\/string>\s*<string>\/cfg\/my\.json<\/string>\s*<string>watch<\/string>/,
    );
    expect(t.saved.length).toBeGreaterThan(0);
  });
});

describe("watch install after uninstall", () => {
  it("re-enables diskWatch, so the reinstalled agent does not skip every tick", async () => {
    const ld: LaunchdDeps = {
      launchctl: async (a) => ({
        code: a[0] === "bootout" ? 3 : 0,
        stdout: "",
        stderr: "",
      }),
      plutil: async () => ({ code: 0, stdout: "", stderr: "" }),
      agentsDir: "/la",
      logsDir: "/logs",
      uid: 501,
      sleep: async () => undefined,
    };
    const off = () =>
      ({
        diskWatch: {
          enabled: false,
          notifier: "osascript",
          volumes: [{ id: "INT", thresholdGiB: 15 }],
        },
      }) as unknown as UserConfig;
    const t = deps({ launchd: () => ld, loadConfig: off });
    await watchInstallCommand({}, t.d);
    expect(t.saved).toMatchObject([{ enabled: true }]);
  });
});

describe("watch check / status", () => {
  const lowCfg = () =>
    ({
      diskWatch: {
        enabled: true,
        notifier: "osascript",
        volumes: [{ id: "INT", thresholdGiB: 15 }],
      },
    }) as unknown as UserConfig;

  it("check --background --dry-run writes nothing and decides notify", async () => {
    const t = deps({ loadConfig: lowCfg });
    expect(
      await watchCheckCommand(
        { background: true, dryRun: true, json: true },
        t.d,
      ),
    ).toBe(0);
    const res = JSON.parse(t.lines.join("\n"));
    expect(res.notices).toMatchObject([{ id: "INT", posted: false }]);
    expect(fs.existsSync("/wh")).toBe(false);
  });

  it("a background tick ends the process itself once the check returns (a hung statfs keeps libuv alive)", async () => {
    const w = world();
    w.find(DATA)!.free = "hang";
    const exit = vi.fn();
    const t = deps({ loadConfig: lowCfg, volumes: w.deps, exit });
    expect(await watchCheckCommand({ background: true }, t.d)).toBe(0);
    expect(exit).toHaveBeenCalledWith(0);
    exit.mockClear();
    await watchCheckCommand({}, t.d);
    expect(exit).not.toHaveBeenCalled();
  });

  it("a background tick never calls the scanner; a foreground check does", async () => {
    const scan = vi.fn(async () => ({}));
    const t = deps({ loadConfig: lowCfg, scan });
    expect(await watchCheckCommand({ background: true }, t.d)).toBe(0);
    expect(scan).not.toHaveBeenCalled();
    expect(await watchCheckCommand({}, t.d)).toBe(0);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("status posts nothing and shows the drive even while paused", async () => {
    const t = deps({
      loadConfig: lowCfg,
      scan: async () => ({ INT: { bytes: 2 * GiB, partial: true } }),
      launchd: () =>
        ({
          launchctl: async () => ({ code: 113, stdout: "", stderr: "" }),
        }) as unknown as LaunchdDeps,
    });
    await watchPauseCommand({}, t.d);
    expect(await watchStatusCommand({ json: true }, t.d)).toBe(0);
    const out = JSON.parse(t.lines.slice(1).join("\n"));
    expect(out.header.pausedUntil).toBe("until resume");
    expect(out.drives[0]).toMatchObject({
      id: "INT",
      status: "low",
      estimate: { bytes: 2 * GiB, partial: true },
      lastNotifiedAt: null,
    });
  });

  it("status --json shows a level-2 drive's plan and the last review run", async () => {
    fs.mkdirSync("/wh/stamps", { recursive: true, mode: 0o700 });
    const plan = {
      planId: "abcdefgh-1-0",
      createdAt: new Date(NOW - 2 * 3600_000).toISOString(),
      expiresAt: new Date(NOW + 22 * 3600_000).toISOString(),
      drive: { uuid: "INT" },
      readyBytes: 9 * GiB,
      needsLookBytes: 30 * GiB,
      deferredUntil: null,
      deferredBy: null,
      lastNeed: { bytes: 600 * GiB, at: new Date(NOW).toISOString() },
    };
    fs.writeFileSync(
      paths.queue,
      JSON.stringify({ version: 1, plans: [plan] }),
    );
    fs.writeFileSync(
      paths.audit,
      JSON.stringify({
        seq: 1,
        ts: new Date(NOW).toISOString(),
        type: "run-end",
        executed: ["a", "b"],
        statfsBefore: GiB,
        statfsAfter: 3 * GiB,
      }) + "\n",
    );
    const t = deps({
      loadConfig: () =>
        ({
          diskWatch: {
            enabled: true,
            volumes: [{ id: "INT", thresholdGiB: 15, level: 2 }],
          },
        }) as unknown as UserConfig,
      launchd: () =>
        ({
          launchctl: async () => ({ code: 113, stdout: "", stderr: "" }),
        }) as unknown as LaunchdDeps,
    });
    expect(await watchStatusCommand({ json: true }, t.d)).toBe(0);
    const out = JSON.parse(t.lines.join("\n"));
    expect(out.drives[0]).toMatchObject({
      level: 2,
      plan: {
        id: "abcdefgh-1-0",
        readyBytes: 9 * GiB,
        lastNeed: { bytes: 600 * GiB },
      },
    });
    expect(out.header.lastRun).toMatchObject({ items: 2, freedBytes: 2 * GiB });
  });

  it("off macOS: commands say unsupported and exit 1; the background tick exits 0", async () => {
    const t = deps({ platform: "linux" });
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await watchStatusCommand({}, t.d)).toBe(1);
    expect(await watchSetupCommand({ yes: true }, t.d)).toBe(1);
    expect(await watchCheckCommand({ background: true }, t.d)).toBe(0);
    expect([...err.mock.calls, ...log.mock.calls].flat().join(" ")).toContain(
      UNSUPPORTED,
    );
    err.mockRestore();
    log.mockRestore();
  });
});

describe("watch pause / resume / install --print-plist", () => {
  it("pause --for 8h writes the until time; resume removes it", async () => {
    const t = deps();
    await watchPauseCommand({ for: "8h" }, t.d);
    expect(JSON.parse(fs.readFileSync(paths.paused, "utf8"))).toEqual({
      until: new Date(NOW + 8 * 3_600_000).toISOString(),
      by: "cli",
    });
    await watchResumeCommand(t.d);
    expect(fs.existsSync(paths.paused)).toBe(false);
    await expect(watchPauseCommand({ for: "soon" }, t.d)).rejects.toThrow(
      /--for/,
    );
  });

  it("install --print-plist prints Homebrew opt paths and touches no launchctl", async () => {
    const t = deps({
      launchd: () =>
        ({
          logsDir: "/logs",
          launchctl: async () => {
            throw new Error("no launchctl");
          },
        }) as unknown as LaunchdDeps,
    });
    expect(await watchInstallCommand({ printPlist: true }, t.d)).toBe(0);
    expect(t.lines.join("\n")).toMatch(
      /<string>watch<\/string>\s*<string>check<\/string>\s*<string>--background<\/string>/,
    );
  });

  it("install --print-plist sends a refused-runtime warning to stderr, keeping stdout a pure plist", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = deps({
        runtime: () => ({
          execPath: "/Volumes/Ext/node/bin/node",
          cliPath: "/Volumes/Ext/squeaky/dist/cli.js",
        }),
        launchd: () => ({ logsDir: "/logs" }) as unknown as LaunchdDeps,
      });
      expect(await watchInstallCommand({ printPlist: true }, t.d)).toBe(0);
      expect(t.lines.join("\n").trimStart().startsWith("<?xml")).toBe(true);
      expect(log).not.toHaveBeenCalled();
      expect(err.mock.calls.join(" ")).toMatch(/install would refuse/);
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  });
});
