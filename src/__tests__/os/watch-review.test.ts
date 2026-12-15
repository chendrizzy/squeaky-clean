import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Real-OS check of the review gate (P4 plan §17): the built CLI refuses without a terminal and under a
// pty wrapper. Both refusals happen before any config, scan or delete. HOME, the watch home and the
// config are temp dirs; --dry-run as well, so nothing could be written even past the gate.
const CLI = path.resolve(__dirname, "../../../dist/cli.js");
const gate = process.platform === "darwin" && fs.existsSync(CLI);

/** A python3 that will not pop the Command Line Tools installer (the /usr/bin stub does without them). */
function findPython(): string | null {
  if (!gate) return null;
  const which = spawnSync("/bin/sh", ["-c", "command -v python3"], {
    encoding: "utf8",
  }).stdout.trim();
  if (!which) return null;
  if (which === "/usr/bin/python3")
    return spawnSync("/usr/bin/xcode-select", ["-p"]).status === 0
      ? which
      : null;
  return which;
}
const python = findPython();

let base: string;
let env: NodeJS.ProcessEnv;
let cfg: string;

beforeAll(() => {
  if (!gate) return;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "watch-rev-")));
  fs.mkdirSync(path.join(base, "home"));
  fs.mkdirSync(path.join(base, "wh"), { mode: 0o700 });
  cfg = path.join(base, "config.json");
  fs.writeFileSync(cfg, "{}");
  env = {
    ...process.env,
    NODE_ENV: "test",
    HOME: path.join(base, "home"),
    SQUEAKY_WATCH_HOME: path.join(base, "wh"),
  };
});
afterAll(() => {
  if (base) fs.rmSync(base, { recursive: true, force: true });
});

describe.skipIf(!gate)("watch review gate (darwin, built CLI)", () => {
  it("a detached child with piped stdio cannot open /dev/tty (or is refused by ancestry): exit 1", async () => {
    const child = spawn(
      process.execPath,
      [CLI, "watch", "review", "--dry-run", "--config", cfg],
      { env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.stdin.end("y\n");
    const code = await new Promise<number | null>((r) => child.on("close", r));
    expect(code).toBe(1);
    expect(out).toMatch(/needs a terminal|not under/);
    expect(fs.readdirSync(path.join(base, "wh"))).toEqual([]);
  });

  // macOS `script` needs a terminal on stdin, which a test run lacks: python's pty module gives it one.
  // `script` is then review's nearest ancestor, so it must be the one named.
  it.skipIf(!python)(
    "under `script` (a pty wrapper) review is refused by the ancestry check",
    () => {
      const argv = [
        "/usr/bin/script",
        "-q",
        "/dev/null",
        process.execPath,
        CLI,
        "watch",
        "review",
        "--dry-run",
        "--config",
        cfg,
      ];
      const r = spawnSync(
        python!,
        [
          "-c",
          "import pty,sys,os; s=pty.spawn(sys.argv[1:]); sys.exit(os.waitstatus_to_exitcode(s))",
          ...argv,
        ],
        { env, input: "y\n", encoding: "utf8", timeout: 30_000 },
      );
      expect(`${r.stdout}${r.stderr}`).toMatch(/not under script/);
      expect(r.status).not.toBe(0);
      expect(fs.readdirSync(path.join(base, "wh"))).toEqual([]);
    },
  );
});
