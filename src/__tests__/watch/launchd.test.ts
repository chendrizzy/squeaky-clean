import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "fs";
import { vol } from "memfs";
import {
  buildPlist,
  watchSpec,
  resolveRuntime,
  installAgent,
  uninstallAgent,
  agentStatus,
  parseLastExit,
  defaultLaunchdDeps,
  launchAgentsDir,
  WatchInstallError,
  WATCH_LABEL,
  type CmdResult,
  type LaunchdDeps,
} from "../../watch/launchd";

const AGENTS = "/la";
const LOGS = "/logs/squeaky-clean";
const ok: CmdResult = { code: 0, stdout: "", stderr: "" };

function harness(
  respond: (args: string[], calls: string[][]) => CmdResult = () => ok,
  plutilCode = 0,
) {
  const calls: string[][] = [];
  const order: string[] = [];
  const deps: LaunchdDeps = {
    launchctl: async (a) => {
      calls.push(a);
      order.push(a[0]);
      return respond(a, calls);
    },
    plutil: async () => ({ code: plutilCode, stdout: "", stderr: "bad" }),
    agentsDir: AGENTS,
    logsDir: LOGS,
    uid: 501,
    sleep: async () => {},
  };
  return { deps, calls, order };
}

const spec = () =>
  watchSpec(
    {
      node: "/opt/homebrew/opt/node/bin/node",
      cli: "/opt/homebrew/opt/squeaky-clean/dist/cli.js",
    },
    "/Users/a b&c",
    LOGS,
  );

beforeEach(() => {
  vol.reset();
  vol.mkdirSync("/", { recursive: true });
});

describe("buildPlist / watchSpec", () => {
  it("puts --config before the subcommand only when a config path is given", () => {
    const rt = { node: "/n/node", cli: "/c/cli.js" };
    expect(watchSpec(rt, "/h", LOGS).argv).toEqual([
      "/n/node",
      "/c/cli.js",
      "watch",
      "check",
      "--background",
    ]);
    expect(watchSpec(rt, "/h", LOGS, "/etc/sq/my.json").argv).toEqual([
      "/n/node",
      "/c/cli.js",
      "--config",
      "/etc/sq/my.json",
      "watch",
      "check",
      "--background",
    ]);
  });

  it("builds the §7 plist with escaping", () => {
    const xml = buildPlist(spec());
    expect(xml).toContain(`<string>${WATCH_LABEL}</string>`);
    expect(xml).toMatch(
      /<string>watch<\/string>\s*<string>check<\/string>\s*<string>--background<\/string>\s*<\/array>/,
    );
    expect(xml).toContain("<key>WorkingDirectory</key>\n  <string>/</string>");
    expect(xml).toContain("<integer>300</integer>");
    expect(xml).toContain("<key>StartOnMount</key>\n  <true/>");
    expect(xml).toContain("/Users/a b&amp;c");
    expect(xml).toContain(
      "/opt/homebrew/bin:/opt/homebrew/opt/node/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
    expect(xml).toContain("watch.stderr.log");
  });
});

describe("resolveRuntime", () => {
  it.each([
    [
      "/opt/homebrew/Cellar/node/25.1.0/bin/node",
      "/opt/homebrew/opt/node/bin/node",
    ],
    [
      "/opt/homebrew/Cellar/node@22/22.3.0/bin/node",
      "/opt/homebrew/opt/node@22/bin/node",
    ],
    ["/usr/local/Cellar/node/25.1.0/bin/node", "/usr/local/opt/node/bin/node"],
  ])("rewrites %s", (inp, want) => {
    expect(
      resolveRuntime(inp, "/opt/homebrew/opt/squeaky-clean/dist/cli.js").node,
    ).toBe(want);
  });
  it("rewrites the squeaky-clean Cellar path", () => {
    const r = resolveRuntime(
      "/opt/homebrew/opt/node/bin/node",
      "/opt/homebrew/Cellar/squeaky-clean/0.6.9/libexec/dist/cli.js",
    );
    expect(r.cli).toBe("/opt/homebrew/opt/squeaky-clean/libexec/dist/cli.js");
  });
  it("refuses /Volumes and version-manager shims", () => {
    expect(() =>
      resolveRuntime("/Volumes/BOLT/volta/node", "/opt/homebrew/x"),
    ).toThrow(WatchInstallError);
    expect(() =>
      resolveRuntime(
        "/opt/homebrew/opt/node/bin/node",
        "/Volumes/CHENDRIX/x/dist/cli.js",
      ),
    ).toThrow(/external volume/);
    for (const p of [
      "/Users/a/.volta/bin/node",
      "/Users/a/.nvm/v1/bin/node",
      "/Users/a/.asdf/shims/node",
      "/Users/a/.local/share/mise/x/node",
    ])
      expect(() => resolveRuntime(p, "/opt/homebrew/x")).toThrow(
        /version manager/,
      );
  });
});

describe("parseLastExit", () => {
  it("parses 0, never exited, 78 and absent", () => {
    expect(parseLastExit("\tlast exit code = 0\n")).toBe(0);
    expect(parseLastExit("last exit code = (never exited)")).toBe("never");
    expect(parseLastExit("last exit code = 78")).toBe(78);
    expect(parseLastExit("nothing")).toBeNull();
  });
});

describe("installAgent", () => {
  it("creates the log dir, then bootout -> rename -> bootstrap -> print", async () => {
    let installed = false;
    const h = harness((a) => {
      if (a[0] === "bootstrap") installed = true;
      if (a[0] === "bootout")
        return { code: 113, stdout: "", stderr: "Could not find service" };
      if (a[0] === "print" && a[1] === `gui/501/${WATCH_LABEL}`)
        return installed ? ok : { code: 113, stdout: "", stderr: "" };
      return ok;
    });
    const r = await installAgent(spec(), h.deps);
    expect(r.status).toBe("installed");
    expect(fs.existsSync(LOGS)).toBe(true);
    expect(fs.existsSync(`${AGENTS}/${WATCH_LABEL}.plist`)).toBe(true);
    expect(fs.existsSync(`${AGENTS}/.${WATCH_LABEL}.plist.tmp`)).toBe(false);
    expect(h.order).toEqual(["print", "bootout", "bootstrap", "print"]);
  });

  it("no GUI domain: refuses with the SSH message and writes nothing", async () => {
    const h = harness((a) =>
      a[1] === "gui/501" ? { code: 113, stdout: "", stderr: "" } : ok,
    );
    await expect(installAgent(spec(), h.deps)).rejects.toThrow(/not over SSH/);
    expect(fs.existsSync(LOGS)).toBe(false);
    expect(fs.existsSync(AGENTS)).toBe(false);
  });

  it("lint failure leaves no plist and never touches launchd state", async () => {
    const h = harness(() => ok, 1);
    await expect(installAgent(spec(), h.deps)).rejects.toThrow(/plutil/);
    expect(fs.readdirSync(AGENTS)).toEqual([]);
    expect(h.order).toEqual(["print"]);
  });

  it("identical plist and loaded: no launchctl writes", async () => {
    const h = harness();
    await installAgent(spec(), h.deps);
    const h2 = harness();
    const r = await installAgent(spec(), h2.deps);
    expect(r.status).toBe("already-installed");
    expect(
      h2.order.filter((o) => o === "bootout" || o === "bootstrap"),
    ).toEqual([]);
    expect(fs.readdirSync(AGENTS)).toEqual([`${WATCH_LABEL}.plist`]);
  });

  it("retries bootstrap EIO once", async () => {
    let boots = 0;
    const h = harness((a) => {
      if (a[0] === "print" && a[1].includes(WATCH_LABEL))
        return boots ? ok : { code: 113, stdout: "", stderr: "" };
      if (a[0] === "bootstrap") {
        boots++;
        return boots === 1 ? { code: 5, stdout: "", stderr: "EIO" } : ok;
      }
      return ok;
    });
    await installAgent(spec(), h.deps);
    expect(boots).toBe(2);
  });

  it("disabled label: prints the Login Items hint", async () => {
    const h = harness((a) => {
      if (a[0] === "print" && a[1].includes(WATCH_LABEL))
        return { code: 113, stdout: "", stderr: "" };
      if (a[0] === "print-disabled")
        return { code: 0, stdout: `"${WATCH_LABEL}" => disabled`, stderr: "" };
      return ok;
    });
    await expect(installAgent(spec(), h.deps)).rejects.toThrow(/Login Items/);
  });

  it("disabled label: a failing bootstrap (EIO) still prints the Login Items hint", async () => {
    const h = harness((a) => {
      if (a[0] === "bootstrap") return { code: 5, stdout: "", stderr: "EIO" };
      if (a[0] === "print" && a[1].includes(WATCH_LABEL))
        return { code: 113, stdout: "", stderr: "" };
      if (a[0] === "print-disabled")
        return { code: 0, stdout: `"${WATCH_LABEL}" => disabled`, stderr: "" };
      return ok;
    });
    await expect(installAgent(spec(), h.deps)).rejects.toThrow(/Login Items/);
  });

  it("a failing bootstrap on an enabled label says the plist is left in place", async () => {
    const h = harness((a) =>
      a[0] === "bootstrap" ? { code: 5, stdout: "", stderr: "EIO" } : ok,
    );
    await expect(installAgent(spec(), h.deps)).rejects.toThrow(/left in place/);
  });

  it("calls ensureWatchHome", async () => {
    let called = false;
    const h = harness();
    h.deps.ensureWatchHome = async () => {
      called = true;
    };
    await installAgent(spec(), h.deps).catch(() => {});
    expect(called).toBe(true);
  });
});

describe("uninstallAgent / agentStatus", () => {
  it("uninstall twice is a no-op", async () => {
    const h = harness();
    await installAgent(spec(), h.deps);
    const gone = harness((a) =>
      a[0] === "bootout"
        ? { code: 3, stdout: "", stderr: "No such process" }
        : ok,
    );
    expect((await uninstallAgent(gone.deps)).status).toBe("removed");
    expect(fs.existsSync(`${AGENTS}/${WATCH_LABEL}.plist`)).toBe(false);
    expect((await uninstallAgent(gone.deps)).status).toBe("not-installed");
  });

  it("agentStatus: ok, broken (78), not loaded, disabled", async () => {
    const mk = (r: (a: string[]) => CmdResult) => harness((a) => r(a)).deps;
    expect(
      await agentStatus(
        mk(() => ({ code: 0, stdout: "last exit code = 0", stderr: "" })),
      ),
    ).toMatchObject({ loaded: true, broken: false, lastExit: 0 });
    expect(
      await agentStatus(
        mk(() => ({ code: 0, stdout: "last exit code = 78", stderr: "" })),
      ),
    ).toMatchObject({ broken: true, reason: "last exit code 78" });
    expect(
      await agentStatus(
        mk((a) =>
          a[0] === "print"
            ? { code: 113, stdout: "", stderr: "" }
            : { code: 0, stdout: "", stderr: "" },
        ),
      ),
    ).toMatchObject({ loaded: false, disabled: false });
    expect(
      await agentStatus(
        mk((a) =>
          a[0] === "print"
            ? { code: 113, stdout: "", stderr: "" }
            : { code: 0, stdout: `"${WATCH_LABEL}" => disabled`, stderr: "" },
        ),
      ),
    ).toMatchObject({ disabled: true });
  });
});

describe("test guards", () => {
  it("default launchctl throws under VITEST and agents dir is not the real one", async () => {
    await expect(
      defaultLaunchdDeps().launchctl(["print", "x"]),
    ).rejects.toThrow(/refused under VITEST/);
    expect(launchAgentsDir()).not.toContain("/Library/LaunchAgents");
  });
});
