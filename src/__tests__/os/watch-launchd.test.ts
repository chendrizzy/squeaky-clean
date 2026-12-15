import { describe, it, expect } from "vitest";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildPlist,
  watchSpec,
  installAgent,
  uninstallAgent,
  WATCH_LABEL,
  type LaunchdDeps,
} from "../../watch/launchd";

const d = describe.skipIf(process.platform !== "darwin");

d("watch launchd (real plutil, fake launchctl)", () => {
  const spec = (logs: string) =>
    watchSpec(
      {
        node: "/opt/homebrew/opt/node/bin/node",
        cli: "/opt/homebrew/opt/squeaky-clean/dist/cli.js",
      },
      "/Users/x & y",
      logs,
    );

  it("generated plist passes real plutil -lint", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wl-"));
    const f = path.join(tmp, "a.plist");
    fs.writeFileSync(f, buildPlist(spec(tmp)));
    const r = cp.spawnSync("/usr/bin/plutil", ["-lint", f], {
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("install/uninstall against temp dirs with a fake launchctl", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wl-"));
    const log = path.join(tmp, "calls.log");
    const agents = path.join(tmp, "agents");
    const logs = path.join(tmp, "logs");
    let loaded = false;
    const deps: LaunchdDeps = {
      launchctl: async (a) => {
        fs.appendFileSync(log, a.join(" ") + "\n");
        if (a[0] === "bootstrap") loaded = true;
        if (a[0] === "bootout") loaded = false;
        const missing =
          a[0] === "print" && a[1].includes(WATCH_LABEL) && !loaded;
        return { code: missing ? 113 : 0, stdout: "", stderr: "" };
      },
      plutil: async (a) => {
        const r = cp.spawnSync("/usr/bin/plutil", a, { encoding: "utf8" });
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
      agentsDir: agents,
      logsDir: logs,
      uid: 501,
      sleep: async () => {},
    };
    expect((await installAgent(spec(logs), deps)).status).toBe("installed");
    expect(
      fs.statSync(path.join(agents, `${WATCH_LABEL}.plist`)).mode & 0o777,
    ).toBe(0o644);
    expect((await installAgent(spec(logs), deps)).status).toBe(
      "already-installed",
    );
    expect((await uninstallAgent(deps)).status).toBe("removed");
    expect(fs.readFileSync(log, "utf8")).toContain("bootstrap gui/501");
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
