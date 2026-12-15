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
