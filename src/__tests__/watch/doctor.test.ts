import { describe, it, expect } from "vitest";
import {
  runDoctor,
  parseProgramArgs,
  type DoctorDeps,
} from "../../watch/doctor";
import { buildPlist, watchSpec } from "../../watch/launchd";

const xml = buildPlist(
  watchSpec(
    {
      node: "/opt/homebrew/opt/node/bin/node",
      cli: "/opt/homebrew/opt/squeaky-clean/dist/cli.js",
    },
    "/h",
    "/l",
  ),
);

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    platform: "darwin",
    config: async () => ({ ok: true, notifier: "terminal-notifier" }),
    plistPath: "/la/x.plist",
    readPlist: async () => xml,
    lintPlist: async () => true,
    agentStatus: async () => ({
      loaded: true,
      disabled: false,
      lastExit: 0,
      broken: false,
      reason: null,
    }),
    runNodeVersion: async () => true,
    exists: async () => true,
    isInternal: async () => true,
    watchHome: async () => ({ ok: true, problems: [] }),
    logsDirExists: async () => true,
    notifierPresent: async () => true,
    fileSize: async () => 10,
    tail: async () => [],
    stderrLog: "/l/watch.stderr.log",
    eventsLog: "/w/events.jsonl",
    runningVersion: "0.6.12",
    brewVersion: async () => "0.6.12",
    ...over,
  };
}
const by = (r: Awaited<ReturnType<typeof runDoctor>>, n: string) =>
  r.find((c) => c.name === n)!;

describe("watch doctor", () => {
  it("parses ProgramArguments", () => {
    expect(parseProgramArgs(xml).slice(-3)).toEqual([
      "watch",
      "check",
      "--background",
    ]);
  });
  it("all healthy: no fail or warn", async () => {
    const r = await runDoctor(deps());
    expect(r.filter((c) => c.level !== "ok")).toEqual([]);
  });
  it("non-darwin is a single fail", async () => {
    expect(await runDoctor(deps({ platform: "linux" }))).toHaveLength(1);
  });
  it("broken agent shows reason and stderr tail", async () => {
    const r = await runDoctor(
      deps({
        agentStatus: async () => ({
          loaded: true,
          disabled: false,
          lastExit: 78,
          broken: true,
          reason: "last exit code 78",
        }),
        tail: async () => ["Cannot find module cli.js"],
      }),
    );
    expect(by(r, "agent").detail).toMatch(
      /agent broken: last exit code 78\nCannot find module/,
    );
  });
  it("banner on with no saved notifier warns; notify off does not", async () => {
    const r = await runDoctor(deps({ config: async () => ({ ok: true }) }));
    expect(by(r, "notifier").level).toBe("warn");
    const off = await runDoctor(
      deps({ config: async () => ({ ok: true, notifyOff: true }) }),
    );
    expect(off.find((c) => c.name === "notifier")).toBeUndefined();
  });

  it("missing cli.js, external drive, missing plist, failing notifier, big log, version drift, scheduler", async () => {
    const r = await runDoctor(
      deps({
        exists: async (p) => !p.endsWith("cli.js"),
        isInternal: async () => false,
        fileSize: async () => 6 * 1024 * 1024,
        notifierPresent: async () => false,
        brewVersion: async () => "0.6.9",
        config: async () => ({
          ok: true,
          notifier: "osascript",
          schedulerEnabled: true,
          unknownExcludes: ["zzz"],
        }),
      }),
    );
    expect(by(r, "cli.js").level).toBe("fail");
    expect(by(r, "node").detail).toMatch(/internal/);
    expect(by(r, "notifier").detail).toMatch(/notifier failing/);
    expect(by(r, "events.jsonl").level).toBe("warn");
    expect(by(r, "version").level).toBe("warn");
    expect(by(r, "scheduler").level).toBe("warn");
    expect(by(r, "excludeCleaners").detail).toContain("zzz");
    const none = await runDoctor(deps({ readPlist: async () => null }));
    expect(by(none, "plist").level).toBe("fail");
  });
});

describe("watch doctor, P4 rows", () => {
  const entry = (type: string, planId?: string) => ({ type, planId });
  const audit = (
    v: Partial<ReturnType<NonNullable<DoctorDeps["verifyAudit"]>>>,
    size = 2048,
  ): Partial<DoctorDeps> => ({
    readAudit: async () => ({ text: "x", size }),
    verifyAudit: () => ({ ok: true, entries: [], ...v }),
  });
  it("P3 callers without the new deps get no new rows", async () => {
    const names = (await runDoctor(deps())).map((c) => c.name);
    expect(names).not.toContain("audit chain");
    expect(names).not.toContain("queue");
    expect(names).not.toContain("agent home");
  });
  it("audit chain: ok, torn tail warns, broken fails, big warns, absent is ok", async () => {
    const ok = by(
      await runDoctor(deps(audit({ entries: [entry("approve")] }))),
      "audit chain",
    );
    expect(ok).toMatchObject({ level: "ok", detail: "ok (1 entries, 2 KB)" });
    expect(
      by(await runDoctor(deps(audit({ tornTail: true }))), "audit chain").level,
    ).toBe("warn");
    const broken = by(
      await runDoctor(deps(audit({ ok: false, brokenAt: 7 }))),
      "audit chain",
    );
    expect(broken).toMatchObject({ level: "fail", detail: "BROKEN at seq 7" });
    expect(
      by(await runDoctor(deps(audit({}, 6 * 1024 * 1024))), "audit chain")
        .level,
    ).toBe("warn");
    const none = await runDoctor(
      deps({ ...audit({}), readAudit: async () => null }),
    );
    expect(by(none, "audit chain").level).toBe("ok");
  });
  it("run-start without a later run-end or run-incomplete is reported", async () => {
    const r = await runDoctor(
      deps(
        audit({
          entries: [
            entry("run-start", "p1"),
            entry("run-end", "p1"),
            entry("run-start", "p2"),
            entry("run-start", "p3"),
            entry("run-incomplete", "p3"),
          ],
        }),
      ),
    );
    const runs = r.filter((c) => c.name === "audit run");
    expect(runs).toMatchObject([
      { level: "warn", detail: "run-start without run-end: p2" },
    ]);
  });
  it("queue: counts live and expired plans; garbage fails; absent is ok", async () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    const run = async (raw: string | null) =>
      by(
        await runDoctor(deps({ now: () => now, readQueue: async () => raw })),
        "queue",
      );
    const plans = JSON.stringify({
      version: 1,
      plans: [
        { expiresAt: "2026-12-16T00:00:00Z" },
        { expiresAt: "2026-12-14T00:00:00Z" },
      ],
    });
    expect(await run(plans)).toMatchObject({
      level: "ok",
      detail: "1 live, 1 expired plan(s)",
    });
    expect((await run("{nope")).level).toBe("fail");
    expect((await run('{"plans":1}')).level).toBe("fail");
    expect((await run(null)).level).toBe("ok");
  });
  it("agent home offline warns with the path", async () => {
    const run = async (reachable: boolean) =>
      by(
        await runDoctor(
          deps({ agentHome: async () => ({ path: "/b/.agent", reachable }) }),
        ),
        "agent home",
      );
    expect(await run(true)).toMatchObject({ level: "ok" });
    expect(await run(false)).toMatchObject({
      level: "warn",
      detail: expect.stringContaining("/b/.agent: offline"),
    });
  });
});
