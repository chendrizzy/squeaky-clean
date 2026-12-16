import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { run } from "../ub/exec";

// Disk-watch P3 lane B: the LaunchAgent. Pure plist/runtime builders plus
// install/uninstall/status over injected launchctl/plutil, so nothing here
// touches the real launchd under test.

export const WATCH_LABEL = "com.squeaky-clean.watch";
const LAUNCHCTL = "/bin/launchctl";
const PLUTIL = "/usr/bin/plutil";
const CMD_TIMEOUT = 15_000;

export interface PlistSpec {
  label: string;
  argv: string[];
  triggers: {
    runAtLoad: boolean;
    startInterval?: number;
    startOnMount?: boolean;
    throttleInterval?: number;
  };
  env: Record<string, string>;
  stderrPath: string;
}

export class WatchInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchInstallError";
  }
}

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LaunchdDeps {
  launchctl: (args: string[]) => Promise<CmdResult>;
  plutil: (args: string[]) => Promise<CmdResult>;
  agentsDir: string;
  logsDir: string;
  uid: number;
  sleep: (ms: number) => Promise<void>;
  /** Creates the watch home (lane A ensureWatchHome); optional so tests can omit it. */
  ensureWatchHome?: () => Promise<void>;
}

const underTest = (): boolean =>
  Boolean(process.env.VITEST || process.env.NODE_ENV === "test");

/** Test guard: never the real ~/Library/LaunchAgents under VITEST. */
export function launchAgentsDir(): string {
  if (underTest()) {
    return (
      process.env.SQUEAKY_LAUNCH_AGENTS_DIR ||
      path.join(os.tmpdir(), `squeaky-launchagents-test-${process.pid}`)
    );
  }
  return path.join(os.homedir(), "Library", "LaunchAgents");
}

export function watchLogsDir(): string {
  if (underTest()) {
    return (
      process.env.SQUEAKY_WATCH_LOGS_DIR ||
      path.join(os.tmpdir(), `squeaky-watchlogs-test-${process.pid}`)
    );
  }
  return path.join(os.homedir(), "Library", "Logs", "squeaky-clean");
}

export function plistPath(agentsDir: string, label = WATCH_LABEL): string {
  return path.join(agentsDir, `${label}.plist`);
}

function realUid(): number {
  // process.getuid is absent on Windows; this module only runs on darwin
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

/** Default deps. launchctl refuses to run under VITEST (a test must inject a fake). */
export function defaultLaunchdDeps(): LaunchdDeps {
  return {
    launchctl: (args) => {
      if (underTest()) {
        return Promise.reject(
          new Error("real launchctl refused under VITEST; inject a fake"),
        );
      }
      return run(LAUNCHCTL, args, CMD_TIMEOUT);
    },
    plutil: (args) => run(PLUTIL, args, CMD_TIMEOUT),
    agentsDir: launchAgentsDir(),
    logsDir: watchLogsDir(),
    uid: realUid(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

// ---------- plist ----------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const str = (k: string, v: string): string =>
  `  <key>${esc(k)}</key>\n  <string>${esc(v)}</string>\n`;
const int = (k: string, v: number): string =>
  `  <key>${esc(k)}</key>\n  <integer>${Math.trunc(v)}</integer>\n`;
const bool = (k: string, v: boolean): string =>
  `  <key>${esc(k)}</key>\n  <${v ? "true" : "false"}/>\n`;

export function buildPlist(spec: PlistSpec): string {
  const t = spec.triggers;
  let x = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  x += `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n`;
  x += `<plist version="1.0">\n<dict>\n`;
  x += str("Label", spec.label);
  x += `  <key>ProgramArguments</key>\n  <array>\n`;
  for (const a of spec.argv) x += `    <string>${esc(a)}</string>\n`;
  x += `  </array>\n`;
  x += bool("RunAtLoad", t.runAtLoad);
  if (t.startInterval !== undefined) x += int("StartInterval", t.startInterval);
  if (t.startOnMount !== undefined) x += bool("StartOnMount", t.startOnMount);
  if (t.throttleInterval !== undefined)
    x += int("ThrottleInterval", t.throttleInterval);
  x += str("ProcessType", "Background");
  x += bool("LowPriorityIO", true);
  x += int("Nice", 10);
  x += int("ExitTimeOut", 30);
  x += str("WorkingDirectory", "/");
  x += `  <key>EnvironmentVariables</key>\n  <dict>\n`;
  for (const k of Object.keys(spec.env).sort()) {
    x += `    <key>${esc(k)}</key>\n    <string>${esc(spec.env[k])}</string>\n`;
  }
  x += `  </dict>\n`;
  x += str("StandardOutPath", "/dev/null");
  x += str("StandardErrorPath", spec.stderrPath);
  x += `</dict>\n</plist>\n`;
  return x;
}

/** The watch agent's spec: 5-minute timer plus mount trigger (§7). */
export function watchSpec(
  runtime: { node: string; cli: string },
  home: string,
  logsDir: string,
  /** absolute --config path the agent must run with (global option, before the subcommand) */
  configPath?: string,
): PlistSpec {
  const nodeDir = runtime.node.slice(0, runtime.node.lastIndexOf("/"));
  const pathDirs = [
    "/opt/homebrew/bin",
    nodeDir,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter((d, i, a) => d && a.indexOf(d) === i);
  return {
    label: WATCH_LABEL,
    argv: [
      runtime.node,
      runtime.cli,
      ...(configPath ? ["--config", configPath] : []),
      "watch",
      "check",
      "--background",
    ],
    triggers: {
      runAtLoad: true,
      startInterval: 300,
      startOnMount: true,
      throttleInterval: 60,
    },
    env: { HOME: home, PATH: pathDirs.join(":") },
    stderrPath: path.join(logsDir, "watch.stderr.log"),
  };
}

// ---------- runtime paths ----------

const CELLAR_RE =
  /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/([^/]+)\/[^/]+\/(.*)$/;
const SHIM_RE = /\/(\.volta|mise|\.local\/share\/mise|\.asdf|\.nvm)(\/|$)/;

function checkStable(p: string, what: string): void {
  if (p.startsWith("/Volumes/")) {
    throw new WatchInstallError(
      `${what} is on an external volume (${p}); the agent must not depend on a drive that can be unmounted. Install squeaky-clean with Homebrew (brew install squeaky-clean) and run "squeaky watch install" from that copy.`,
    );
  }
  if (SHIM_RE.test(p)) {
    throw new WatchInstallError(
      `${what} is under a version manager (${p}); its path changes with the active version. Use the Homebrew node and squeaky-clean, then run "squeaky watch install" again.`,
    );
  }
}

/** Version-pinned Homebrew Cellar paths become the stable opt/ links. Pure. */
export function resolveRuntime(
  execPath: string,
  cliPath: string,
): { node: string; cli: string } {
  const stable = (p: string): string => {
    const m = CELLAR_RE.exec(p);
    return m ? `${m[1]}/opt/${m[2]}/${m[3]}` : p;
  };
  const node = stable(execPath);
  const cli = stable(cliPath);
  checkStable(node, "node");
  checkStable(cli, "squeaky-clean (cli.js)");
  return { node, cli };
}

// ---------- launchctl helpers ----------

const target = (uid: number, label = WATCH_LABEL): string =>
  `gui/${uid}/${label}`;

function isNotLoaded(r: CmdResult): boolean {
  return (
    r.code === 3 ||
    r.code === 113 ||
    /No such process|Could not find (specified )?service|not found/i.test(
      r.stderr + r.stdout,
    )
  );
}

/** Parses `last exit code` from `launchctl print`: a number, "never", or null (absent). */
export function parseLastExit(printOut: string): number | "never" | null {
  const m = /last exit code\s*=\s*(.+)/.exec(printOut);
  if (!m) return null;
  const v = m[1].trim();
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  return /never/i.test(v) ? "never" : null;
}

function labelDisabled(out: string, label: string): boolean {
  const re = new RegExp(`"${label.replace(/\./g, "\\.")}"\\s*=>\\s*(\\w+)`);
  const m = re.exec(out);
  return m ? m[1] === "disabled" || m[1] === "true" : false;
}

export interface AgentStatus {
  loaded: boolean;
  disabled: boolean;
  lastExit: number | "never" | null;
  broken: boolean;
  reason: string | null;
}

export async function agentStatus(
  deps: Pick<LaunchdDeps, "launchctl" | "uid">,
  label = WATCH_LABEL,
): Promise<AgentStatus> {
  const p = await deps.launchctl(["print", target(deps.uid, label)]);
  if (p.code !== 0) {
    const d = await deps.launchctl(["print-disabled", `gui/${deps.uid}`]);
    const disabled = d.code === 0 && labelDisabled(d.stdout, label);
    return {
      loaded: false,
      disabled,
      lastExit: null,
      broken: false,
      reason: disabled ? "disabled in Login Items" : "not loaded",
    };
  }
  const lastExit = parseLastExit(p.stdout);
  const broken = typeof lastExit === "number" && lastExit !== 0;
  return {
    loaded: true,
    disabled: false,
    lastExit,
    broken,
    reason: broken ? `last exit code ${lastExit}` : null,
  };
}

// ---------- install / uninstall ----------

export interface InstallResult {
  status: "installed" | "already-installed";
  plist: string;
}

export async function installAgent(
  spec: PlistSpec,
  deps: LaunchdDeps,
): Promise<InstallResult> {
  const { launchctl, plutil, agentsDir, logsDir, uid } = deps;
  const tgt = target(uid, spec.label);

  // 0. preconditions
  const gui = await launchctl(["print", `gui/${uid}`]);
  if (gui.code !== 0) {
    throw new WatchInstallError(
      "no GUI session for this user: run setup from a logged-in desktop session, not over SSH",
    );
  }
  await fs.promises.mkdir(logsDir, { recursive: true, mode: 0o700 });
  await deps.ensureWatchHome?.();
  await fs.promises.mkdir(agentsDir, { recursive: true });

  // 1. build, write temp, lint
  const xml = buildPlist(spec);
  const final = plistPath(agentsDir, spec.label);
  const tmp = path.join(agentsDir, `.${spec.label}.plist.tmp`);
  await fs.promises.writeFile(tmp, xml, { mode: 0o644 });
  const lint = await plutil(["-lint", tmp]);
  if (lint.code !== 0) {
    await fs.promises.rm(tmp, { force: true });
    throw new WatchInstallError(
      `plutil -lint failed: ${(lint.stderr || lint.stdout).trim()}`,
    );
  }

  // 2. idempotent
  const current = await fs.promises.readFile(final, "utf8").catch(() => null);
  if (current === xml && (await launchctl(["print", tgt])).code === 0) {
    await fs.promises.rm(tmp, { force: true });
    return { status: "already-installed", plist: final };
  }

  // 3. bootout (not loaded is fine)
  const out = await launchctl(["bootout", tgt]);
  if (out.code !== 0 && !isNotLoaded(out)) {
    await fs.promises.rm(tmp, { force: true });
    throw new WatchInstallError(
      `launchctl bootout failed (${out.code}): ${out.stderr.trim()}`,
    );
  }

  // 4. atomic replace
  await fs.promises.rename(tmp, final);
  await fs.promises.chmod(final, 0o644);

  // 5. bootstrap, EIO retried once
  let boot = await launchctl(["bootstrap", `gui/${uid}`, final]);
  if (boot.code === 5) {
    await deps.sleep(1000);
    boot = await launchctl(["bootstrap", `gui/${uid}`, final]);
  }
  const disabledHint = async () => {
    const d = await launchctl(["print-disabled", `gui/${uid}`]);
    if (d.code === 0 && labelDisabled(d.stdout, spec.label)) {
      throw new WatchInstallError(
        `${spec.label} is disabled: re-enable it in System Settings > General > Login Items & Extensions, then run "squeaky watch install" again`,
      );
    }
  };
  if (boot.code !== 0) {
    await disabledHint();
    throw new WatchInstallError(
      `launchctl bootstrap failed (${boot.code}): ${boot.stderr.trim()}; the plist is left in place at ${final} but not loaded`,
    );
  }

  // 6. verify
  if ((await launchctl(["print", tgt])).code !== 0) {
    await disabledHint();
    throw new WatchInstallError(`${spec.label} did not load after bootstrap`);
  }
  return { status: "installed", plist: final };
}

export async function uninstallAgent(
  deps: Pick<LaunchdDeps, "launchctl" | "agentsDir" | "uid">,
  label = WATCH_LABEL,
): Promise<{ status: "removed" | "not-installed" }> {
  const out = await deps.launchctl(["bootout", target(deps.uid, label)]);
  if (out.code !== 0 && !isNotLoaded(out)) {
    throw new WatchInstallError(
      `launchctl bootout failed (${out.code}): ${out.stderr.trim()}`,
    );
  }
  const file = plistPath(deps.agentsDir, label);
  const existed = await fs.promises
    .access(file)
    .then(() => true)
    .catch(() => false);
  await fs.promises.rm(file, { force: true });
  return { status: existed || out.code === 0 ? "removed" : "not-installed" };
}
