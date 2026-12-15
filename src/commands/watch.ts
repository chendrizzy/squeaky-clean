// `squeaky watch`: per-drive minimum free space, notify only (disk-watch P3 plan §8).
// P3 never cleans: the only scan is a foreground dry run for the estimate.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import inquirer from "inquirer";
import { config } from "../config";
import { printError, printWarning } from "../utils/cli";
import type { UserConfig } from "../types";
import { run } from "../ub/exec";
import {
  WATCH_ALLOWLIST,
  defaultThresholdGiB,
  parseDiskWatch,
  type DiskWatchConfig,
  type NotifierBackend,
  type WatchVolumeConfig,
} from "../watch/config";
import {
  DATA_VOLUME,
  ensureWatchHome,
  isOnInternalDrive,
  peekAgentLock,
  watchPaths,
  type WatchPaths,
} from "../watch/home";
import {
  defaultVolumeDeps,
  enumerateVolumes,
  freeBytes,
  type Mounted,
  type VolumeDeps,
} from "../watch/volumes";
import {
  defaultCheckDeps,
  displayName,
  fmtAge,
  fmtGiB,
  runCheck,
  type CheckDeps,
  type CheckResult,
  type EstimateScanner,
} from "../watch/check";
import {
  appendEvent,
  readPause,
  readState,
  removePause,
  writePause,
} from "../watch/state";
import { notifierAvailable, sendTestBanner } from "../watch/notify";
import {
  WatchInstallError,
  agentStatus,
  buildPlist,
  defaultLaunchdDeps,
  installAgent,
  plistPath,
  resolveRuntime,
  uninstallAgent,
  watchSpec,
  type AgentStatus,
  type LaunchdDeps,
} from "../watch/launchd";
import { runDoctor, type DoctorCheck } from "../watch/doctor";

const GiB = 1024 ** 3;
const HOUR = 3_600_000;
export const UNSUPPORTED = "squeaky watch is macOS-only for now";
const BREW_NOTE =
  "Run `squeaky watch uninstall` before `brew uninstall squeaky-clean`.";

/** The owner's minimums (owner decision 2026-12-15); every other drive gets clamp(5%,10,50). */
const OWNER_PREFILL_GIB: Record<string, number> = { CHENDRIX: 50, BOLT: 100 };
const INTERNAL_PREFILL_GIB = 15;

export interface WatchCmdDeps {
  platform: NodeJS.Platform;
  now(): number;
  /** seconds since boot; the check holds notices for a grace period after boot */
  uptimeSec(): number;
  paths: WatchPaths;
  volumes: VolumeDeps;
  /** whole user config, strict (throws when corrupt) */
  loadConfig(): UserConfig;
  saveDiskWatch(dw: DiskWatchConfig): void;
  checkDeps(): CheckDeps;
  /** foreground estimate scan; a lazy import so nothing else loads the cleaners */
  scan: EstimateScanner;
  launchd(): LaunchdDeps;
  prompt: typeof inquirer.prompt;
  notifierAvailable(b: NotifierBackend): Promise<boolean>;
  testBanner(b: NotifierBackend): Promise<{ ok: boolean }>;
  runtime(): { execPath: string; cliPath: string };
  isInternal(p: string): Promise<boolean>;
  out(line: string): void;
  /** background tick only: end the process once the check returns (a timed-out statfs keeps libuv alive) */
  exit?(code: number): void;
}

function resolveDeps(over: Partial<WatchCmdDeps>): WatchCmdDeps {
  const d: WatchCmdDeps = {
    platform: process.platform,
    now: Date.now,
    uptimeSec: os.uptime,
    paths: watchPaths(),
    volumes: defaultVolumeDeps,
    loadConfig: () => config.loadStrict(),
    saveDiskWatch: (dw) => config.set({ diskWatch: dw }),
    checkDeps: () => ({
      ...defaultCheckDeps(),
      platform: d.platform,
      now: d.now,
      uptimeSec: d.uptimeSec,
      paths: d.paths,
      volumes: d.volumes,
      loadConfig: d.loadConfig,
      ensureHome: (u) => ensureWatchHome(u, d.paths),
    }),
    scan: async (targets) =>
      (await import("../watch/estimate")).scanEstimates(targets),
    launchd: defaultLaunchdDeps,
    prompt: inquirer.prompt,
    notifierAvailable: (b) => notifierAvailable(b),
    testBanner: (b) => sendTestBanner(b),
    runtime: () => ({
      execPath: process.execPath,
      cliPath: fs.realpathSync(process.argv[1]),
    }),
    isInternal: async (p) => isOnInternalDrive(await fs.promises.realpath(p)),
    out: (l) => console.log(l),
    ...over,
  };
  return d;
}

function macOnly(d: WatchCmdDeps): boolean {
  if (d.platform === "darwin") return true;
  printError(UNSUPPORTED);
  return false;
}

const printJson = (d: WatchCmdDeps, v: unknown) =>
  d.out(JSON.stringify(v, null, 2));

// ---------- check ----------

export async function watchCheckCommand(
  opts: { background?: boolean; dryRun?: boolean; json?: boolean },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  const background = !!opts.background;
  if (d.platform !== "darwin") {
    if (background) return 0; // launchd must never see a failure here
    printError(UNSUPPORTED);
    return 1;
  }
  const deps = d.checkDeps();
  // the scan branch is unreachable from a background tick
  if (!background) deps.scan = d.scan;
  const res = await runCheck({ background, dryRun: !!opts.dryRun }, deps);
  if (opts.json) printJson(d, res);
  else if (!background) printCheck(d, res);
  if (background) {
    d.exit?.(0);
    return 0;
  }
  return res.configError ? 1 : 0;
}

function printCheck(d: WatchCmdDeps, res: CheckResult): void {
  if (res.configError) {
    printError(`config invalid: ${res.configError}`);
    return;
  }
  if (res.skipped) {
    d.out(`watch check skipped: ${res.skipped}`);
    return;
  }
  for (const w of res.warnings) printWarning(w);
  for (const [id, s] of Object.entries(res.drives))
    d.out(
      `${displayName(s)}: ${s.presence}, ${s.status}, ${s.freeBytes === null ? "free unknown" : `${fmtGiB(s.freeBytes)} free`} (minimum ${fmtGiB(s.thresholdBytes)})${res.scans[id] ? ` - ${res.scans[id]}` : ""}`,
    );
  for (const n of res.notices)
    d.out(
      `${n.posted ? "notified" : "would notify"}: ${n.message}${n.error ? ` (${n.error})` : ""}`,
    );
}

// ---------- status ----------

export async function watchStatusCommand(
  opts: { json?: boolean },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  const now = d.now();
  const deps = d.checkDeps();
  const pause = await readPause(d.paths, now);
  // status shows the drives even while paused; noNotify posts nothing and keeps every throttle
  const res = await runCheck(
    { background: false, dryRun: false, noNotify: true },
    {
      ...deps,
      scan: d.scan,
      store: { ...deps.store, readPause: async () => null },
    },
  );
  if (res.configError) {
    printError(`config invalid: ${res.configError} (run squeaky watch doctor)`);
    return 1;
  }
  let cfg: DiskWatchConfig | null = null;
  const parsed = parseDiskWatch(d.loadConfig().diskWatch);
  if (parsed.ok) cfg = parsed.config;
  const state = await readState(d.paths, { dryRun: true });
  const agent = await safeAgentStatus(d);
  const lock = await peekAgentLock();
  const configured = new Set(cfg?.volumes.map((v) => v.id));
  const notWatched = Object.values(state.volumeCache)
    .filter((e) => e !== "dropped" && e.uuid && !configured.has(e.uuid))
    .map((e) => (e === "dropped" ? "" : e.volumeName));
  const renotifyMs = (cfg?.defaults.renotifyHours ?? 24) * HOUR;
  const rows = (cfg?.volumes ?? []).map((v) => {
    const s = res.drives[v.id] ?? state.drives[v.id];
    const last = s?.lastNotifiedAt ? Date.parse(s.lastNotifiedAt) : null;
    return {
      id: v.id,
      name: s ? displayName(s, v.label) : (v.label ?? v.id),
      presence: s?.presence ?? "offline",
      lastSeenAt: s?.lastSeenAt ?? null,
      freeBytes: s?.freeBytes ?? null,
      thresholdBytes: s?.thresholdBytes ?? null,
      status: s?.status ?? "ok",
      level: v.level,
      estimate: s?.estimate ?? null,
      lastNotifiedAt: s?.lastNotifiedAt ?? null,
      nextAllowedAt:
        last !== null ? new Date(last + renotifyMs).toISOString() : null,
      scan: res.scans[v.id] ?? null,
    };
  });
  const header = {
    enabled: cfg?.enabled ?? false,
    job: agent.reason ?? (agent.loaded ? "loaded" : "not loaded"),
    lastExit: agent.lastExit,
    pausedUntil: pause ? (pause.until ?? "until resume") : null,
    agentBusy: lock.state === "free" ? null : lock.message,
    notifier:
      cfg?.notify === "off"
        ? "off"
        : `${cfg?.notifier ?? "none saved"}${state.notifierFailing ? " (notifier failing)" : ""}`,
    watchHome: d.paths.home,
  };
  if (opts.json) {
    printJson(d, { header, drives: rows, notWatched });
    return 0;
  }
  if (!cfg?.enabled)
    d.out("squeaky watch is not set up: run squeaky watch setup");
  d.out(
    `job: ${header.job}${agent.broken ? " (agent broken)" : ""} | paused: ${header.pausedUntil ?? "no"} | notifier: ${header.notifier}`,
  );
  if (header.agentBusy) d.out(header.agentBusy);
  d.out(`watch home: ${header.watchHome}`);
  for (const r of rows) {
    const est = r.estimate
      ? `${r.estimate.partial ? "at least " : "about "}${fmtGiB(r.estimate.bytes)} (${fmtAge(now - Date.parse(r.estimate.measuredAt))} ago)`
      : "not measured";
    const where =
      r.presence === "offline"
        ? `offline${r.lastSeenAt ? `, last seen ${r.lastSeenAt.slice(0, 10)}` : ""}`
        : r.presence;
    d.out(
      `  ${r.name} (${r.id.slice(0, 8)}): ${where}, ${r.freeBytes === null ? "free unknown" : `${fmtGiB(r.freeBytes)} free`}, minimum ${r.thresholdBytes ? fmtGiB(r.thresholdBytes) : "?"}, ${r.status}, level ${r.level}, estimate ${est}, last notified ${r.lastNotifiedAt ?? "never"}${r.nextAllowedAt ? `, next ${r.nextAllowedAt}` : ""}${r.scan ? ` - ${r.scan}` : ""}`,
    );
  }
  for (const n of notWatched) d.out(`  ${n}: not watched`);
  d.out(
    "Caution and manual items (e.g. agent-scratch) are not counted; see squeaky clean --dry-run.",
  );
  return 0;
}

async function safeAgentStatus(d: WatchCmdDeps): Promise<AgentStatus> {
  try {
    return await agentStatus(d.launchd());
  } catch (e) {
    return {
      loaded: false,
      disabled: false,
      lastExit: null,
      broken: false,
      reason: `unknown (${(e as Error).message})`,
    };
  }
}

// ---------- setup ----------

export interface SetupOptions {
  drive?: string[];
  level?: string;
  notify?: string;
  quietHours?: string;
  exclude?: string[];
  yes?: boolean;
  install?: boolean;
  printPlist?: boolean;
}

interface Candidate {
  id: string;
  name: string;
  mounted: Mounted | null;
  free: number | null;
  prev: WatchVolumeConfig | null;
}

function prefillGiB(c: Candidate): number {
  if (c.prev?.thresholdGiB) return c.prev.thresholdGiB;
  if (c.mounted?.mount === DATA_VOLUME) return INTERNAL_PREFILL_GIB;
  return (
    OWNER_PREFILL_GIB[c.name] ?? defaultThresholdGiB(c.mounted?.totalBytes ?? 0)
  );
}

function findDrive(cands: Candidate[], key: string): Candidate {
  const k = key.toLowerCase();
  const c = cands.find(
    (x) =>
      x.id.toLowerCase() === k ||
      x.name.toLowerCase() === k ||
      x.prev?.label?.toLowerCase() === k,
  );
  if (!c)
    throw new Error(
      `no drive "${key}" (known: ${cands.map((x) => x.name).join(", ") || "none"})`,
    );
  return c;
}

/** "23:00-08:00" | "none" */
function parseQuiet(s: string): DiskWatchConfig["quietHours"] {
  if (s === "none") return null;
  const m = /^(\d\d:\d\d)-(\d\d:\d\d)$/.exec(s);
  if (!m) throw new Error(`--quiet-hours expects HH:MM-HH:MM or none: ${s}`);
  return { start: m[1], end: m[2] };
}

export async function watchSetupCommand(
  opts: SetupOptions,
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  const interactive = !opts.yes;
  const raw = d.loadConfig(); // throws on a corrupt config: refuse
  const prevParsed = parseDiskWatch(raw.diskWatch);
  if (!prevParsed.ok)
    throw new Error(
      `${prevParsed.error}; fix or remove the diskWatch block first`,
    );
  const prev = prevParsed.config;
  d.out(
    "squeaky watch checks free space every 5 minutes and posts a notification when a drive is under its minimum. It never cleans anything. macOS will show a 'Background Items Added' banner when the agent is installed.",
  );

  // 1. drives
  const en = await enumerateVolumes({}, d.volumes);
  const cands: Candidate[] = [];
  for (const m of en.mounted) {
    if (!m.uuid || cands.some((c) => c.id === m.uuid)) continue;
    cands.push({
      id: m.uuid,
      name: m.volumeName,
      mounted: m,
      free: await freeBytes(m.mount, d.volumes),
      prev: prev.volumes.find((v) => v.id === m.uuid) ?? null,
    });
  }
  for (const v of prev.volumes)
    if (!cands.some((c) => c.id === v.id))
      cands.push({
        id: v.id,
        name: v.label ?? v.id,
        mounted: null,
        free: null,
        prev: v,
      });
  if (!cands.length) throw new Error("no watchable drive found");

  const minGiB = new Map(cands.map((c) => [c.id, prefillGiB(c)]));
  for (const spec of opts.drive ?? []) {
    const i = spec.lastIndexOf("=");
    const g = Number(spec.slice(i + 1));
    if (i < 1 || !(g > 0))
      throw new Error(`--drive expects <uuid|name>=<GiB>: ${spec}`);
    minGiB.set(findDrive(cands, spec.slice(0, i)).id, g);
  }
  const excludes = new Map<string, string[]>();
  for (const spec of opts.exclude ?? []) {
    const i = spec.lastIndexOf(":");
    const cleaner = spec.slice(i + 1);
    if (i < 1 || !(WATCH_ALLOWLIST as readonly string[]).includes(cleaner))
      throw new Error(
        `--exclude expects <drive>:<cleaner>, cleaner one of ${WATCH_ALLOWLIST.join(", ")}: ${spec}`,
      );
    const id = findDrive(cands, spec.slice(0, i)).id;
    excludes.set(id, [...(excludes.get(id) ?? []), cleaner]);
  }
  if (opts.level !== undefined && !["0", "1"].includes(opts.level))
    throw new Error("--level must be 0 or 1 (2-4 arrive with later releases)");
  if (opts.notify !== undefined && !["banner", "off"].includes(opts.notify))
    throw new Error("--notify must be banner or off");
  const quietHours =
    opts.quietHours !== undefined
      ? parseQuiet(opts.quietHours)
      : prev.quietHours;

  const label = (c: Candidate) =>
    `${c.name}${c.mounted ? (c.mounted.internal ? " (internal)" : " (external)") : " (offline)"}${c.free !== null && c.mounted ? `, ${fmtGiB(c.free)} free of ${fmtGiB(c.mounted.totalBytes)}` : ""}`;
  let chosen = cands;
  if (interactive) {
    const a = await d.prompt([
      {
        type: "checkbox",
        name: "drives",
        message: "Which drives should be watched?",
        choices: cands.map((c) => ({
          name: label(c),
          value: c.id,
          checked: true,
        })),
      },
    ]);
    chosen = cands.filter((c) => (a.drives as string[]).includes(c.id));
    if (!chosen.length) {
      d.out("No drive chosen; nothing changed.");
      return 0;
    }
    d.out(
      "Minimum free is the df figure (bavail), lower than Finder's 'available', which counts purgeable space.",
    );
    for (const c of chosen) {
      const r = await d.prompt([
        {
          type: "number",
          name: "gib",
          message: `Minimum free on ${c.name}, in GiB`,
          default: minGiB.get(c.id),
          validate: (n: number) => n > 0 || "a number above 0",
        },
      ]);
      minGiB.set(c.id, Number(r.gib));
    }
  } else for (const c of cands) d.out(`  ${label(c)}`);

  // 3. how to be told
  let notify = (opts.notify ?? prev.notify) as "banner" | "off";
  if (interactive && opts.notify === undefined) {
    const r = await d.prompt([
      {
        type: "list",
        name: "notify",
        message: "How should squeaky tell you?",
        choices: [
          { name: "a notification banner", value: "banner" },
          { name: "off (status only)", value: "off" },
        ],
        default: notify,
      },
    ]);
    notify = r.notify;
  }
  let notifier = prev.notifier;
  if (notify === "banner" && interactive) {
    notifier = undefined;
    for (const b of ["terminal-notifier", "osascript"] as const) {
      if (!(await d.notifierAvailable(b))) continue;
      await d.testBanner(b);
      const r = await d.prompt([
        {
          type: "confirm",
          name: "seen",
          message: `Did you see a squeaky-clean notification (${b})?`,
          default: true,
        },
      ]);
      if (r.seen) {
        notifier = b;
        break;
      }
    }
    if (!notifier) {
      notify = "off";
      d.out("No notification was seen: notifications are off (status only).");
    }
  } else if (notify === "banner" && !notifier)
    printWarning(
      "no notifier chosen yet: run `squeaky watch setup` without --yes to send a test banner; until then nothing is posted",
    );

  const next: DiskWatchConfig = {
    ...prev,
    enabled: true,
    notify,
    ...(notifier ? { notifier } : {}),
    quietHours,
    volumes: chosen.map((c) => ({
      ...c.prev,
      id: c.id,
      label: c.prev?.label ?? c.name,
      thresholdGiB: minGiB.get(c.id),
      level: (opts.level !== undefined
        ? Number(opts.level)
        : (c.prev?.level ?? 1)) as 0 | 1,
      excludeCleaners: [
        ...new Set([
          ...(c.prev?.excludeCleaners ?? []),
          ...(excludes.get(c.id) ?? []),
        ]),
      ],
    })),
  };
  if (!notifier) delete next.notifier;
  const check = parseDiskWatch(next);
  if (!check.ok) throw new Error(check.error);

  // 4. preview and confirm
  d.out("Would alert now:");
  for (const c of chosen) {
    const min = (minGiB.get(c.id) ?? 0) * GiB;
    d.out(
      c.free === null
        ? `  ${c.name}: offline or unknown`
        : `  ${c.name}: ${fmtGiB(c.free)} free, minimum ${fmtGiB(min)}${c.free < min ? " - LOW, would alert" : ""}`,
    );
  }
  const install = opts.install !== false;
  let plist: string | null = null;
  if (install || opts.printPlist) plist = planPlist(d, !install);
  if (opts.printPlist && plist) d.out(plist);
  if (interactive) {
    d.out(`diskWatch config:\n${JSON.stringify(check.config, null, 2)}`);
    if (plist && !opts.printPlist) d.out(plist);
    const r = await d.prompt([
      {
        type: "confirm",
        name: "ok",
        message: install
          ? "Save this config and install the watch agent?"
          : "Save this config?",
        default: true,
      },
    ]);
    if (!r.ok) {
      d.out("Nothing changed.");
      return 0;
    }
  }

  d.saveDiskWatch(check.config);
  await ensureWatchHome(
    check.config.volumes.map((v) => v.id),
    d.paths,
  );
  await appendEvent(d.paths, {
    at: new Date(d.now()).toISOString(),
    type: "setup",
    drives: check.config.volumes.map((v) => v.id),
  });
  d.out(`Saved diskWatch to ${config.getConfigPath()}`);
  if (interactive) {
    // the first estimate: a foreground dry run for the low drives
    const res = await runCheck(
      { background: false, dryRun: false, noNotify: true },
      { ...d.checkDeps(), scan: d.scan },
    );
    for (const [id, s] of Object.entries(res.drives))
      if (s.estimate)
        d.out(
          `  ${displayName(s)}: about ${fmtGiB(s.estimate.bytes)} can be cleared${res.scans[id] ? ` (${res.scans[id]})` : ""}`,
        );
  } else d.out("The first estimate is measured by `squeaky watch check`.");

  if (install) {
    const code = await doInstall(d);
    if (code !== 0) return code;
  }
  d.out(
    `Pause: squeaky watch pause --for 8h. Remove: squeaky watch uninstall. ${BREW_NOTE}`,
  );
  return 0;
}

// ---------- install / uninstall ----------

/** The plist for this run's runtime. With `lenient` a refused runtime still prints (with a warning). */
function planPlist(d: WatchCmdDeps, lenient: boolean): string {
  const rt = d.runtime();
  let r: { node: string; cli: string };
  try {
    r = resolveRuntime(rt.execPath, rt.cliPath);
  } catch (e) {
    if (!lenient) throw e;
    // stderr: stdout carries only the plist, so it can be saved and plutil-linted.
    console.error(`warning: install would refuse: ${(e as Error).message}`);
    r = { node: rt.execPath, cli: rt.cliPath };
  }
  return buildPlist(watchSpec(r, os.homedir(), d.launchd().logsDir));
}

async function doInstall(d: WatchCmdDeps): Promise<number> {
  const rt = d.runtime();
  const ld = d.launchd();
  const spec = watchSpec(
    resolveRuntime(rt.execPath, rt.cliPath),
    os.homedir(),
    ld.logsDir,
  );
  let ids: string[] = [];
  const parsed = parseDiskWatch(d.loadConfig().diskWatch);
  if (parsed.ok) ids = parsed.config.volumes.map((v) => v.id);
  // uninstall turns diskWatch off; a reinstall without this would load an agent that skips every tick
  const reEnable = parsed.ok && !parsed.config.enabled;
  const res = await installAgent(spec, {
    ...ld,
    ensureWatchHome: async () => {
      await ensureWatchHome(ids, d.paths);
      for (const p of [d.paths.home, ld.logsDir])
        if (!(await d.isInternal(p)))
          throw new WatchInstallError(
            `${p} is not on the internal drive; the agent must not depend on a drive that can be unmounted`,
          );
    },
  });
  if (parsed.ok && reEnable) {
    d.saveDiskWatch({ ...parsed.config, enabled: true });
    d.out("diskWatch.enabled is now true again.");
  } else if (!parsed.ok)
    d.out("No valid diskWatch config yet: run squeaky watch setup.");
  await appendEvent(d.paths, {
    at: new Date(d.now()).toISOString(),
    type: "install",
    status: res.status,
  });
  d.out(
    res.status === "already-installed"
      ? `Already installed: ${res.plist}`
      : `Installed ${res.plist}`,
  );
  return watchDoctorCommand({}, d);
}

export async function watchInstallCommand(
  opts: { printPlist?: boolean },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (opts.printPlist) {
    d.out(planPlist(d, true));
    return 0;
  }
  if (!macOnly(d)) return 1;
  return doInstall(d);
}

export async function watchUninstallCommand(
  opts: { purge?: boolean },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  const r = await uninstallAgent(d.launchd());
  const raw = d.loadConfig();
  const parsed = parseDiskWatch(raw.diskWatch);
  if (raw.diskWatch && parsed.ok && parsed.config.enabled)
    d.saveDiskWatch({ ...parsed.config, enabled: false });
  if (opts.purge)
    await fs.promises.rm(d.paths.home, { recursive: true, force: true });
  else
    await appendEvent(d.paths, {
      at: new Date(d.now()).toISOString(),
      type: "uninstall",
      status: r.status,
    });
  d.out(
    r.status === "removed"
      ? "Watch agent removed; config and history kept (diskWatch.enabled is now false)."
      : "Watch agent was not installed.",
  );
  if (opts.purge) d.out(`Removed ${d.paths.home}`);
  return 0;
}

// ---------- doctor ----------

function brewVersion(): Promise<string | null> {
  return fs.promises
    .realpath("/opt/homebrew/opt/squeaky-clean")
    .then((p) => path.basename(p))
    .catch(() => null);
}

function runningVersion(): string {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"),
    ).version as string;
  } catch {
    return "unknown";
  }
}

export async function watchDoctorCommand(
  opts: { json?: boolean },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  const ld = d.launchd();
  const plist = plistPath(ld.agentsDir);
  const exists = (p: string) =>
    fs.promises.access(p).then(
      () => true,
      () => false,
    );
  const size = (p: string) =>
    fs.promises.stat(p).then(
      (s) => s.size,
      () => null,
    );
  const stderrLog = path.join(ld.logsDir, "watch.stderr.log");
  const checks: DoctorCheck[] = await runDoctor({
    platform: d.platform,
    config: async () => {
      try {
        const raw = d.loadConfig();
        const p = parseDiskWatch(raw.diskWatch);
        if (!p.ok) return { ok: false, error: p.error };
        return {
          ok: true,
          unknownExcludes: p.config.volumes
            .flatMap((v) => v.excludeCleaners)
            .filter((c) => !(WATCH_ALLOWLIST as readonly string[]).includes(c)),
          schedulerEnabled: raw.scheduler?.enabled === true,
          notifier: p.config.notify === "off" ? undefined : p.config.notifier,
          notifyOff: p.config.notify === "off",
        };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
    plistPath: plist,
    readPlist: () => fs.promises.readFile(plist, "utf8").catch(() => null),
    lintPlist: async () => (await ld.plutil(["-lint", plist])).code === 0,
    agentStatus: () => safeAgentStatus(d),
    runNodeVersion: async (node) =>
      (await run(node, ["--version"], 5000).catch(() => ({ code: 1 }))).code ===
      0,
    exists,
    isInternal: (p) => d.isInternal(p).catch(() => false),
    watchHome: async () => {
      const problems: string[] = [];
      try {
        const st = await fs.promises.lstat(d.paths.home);
        if (st.isSymbolicLink() || !st.isDirectory())
          problems.push(`${d.paths.home} is not a real directory`);
        if ((st.mode & 0o777) !== 0o700)
          problems.push(`mode ${(st.mode & 0o777).toString(8)}, want 700`);
        const uid = process.getuid?.();
        if (uid !== undefined && st.uid !== uid)
          problems.push("not owned by you");
        if (!(await exists(d.paths.stamps))) problems.push("stamps/ missing");
        if (!(await d.isInternal(d.paths.home).catch(() => false)))
          problems.push("not on the internal drive");
      } catch {
        problems.push(`${d.paths.home} missing (run squeaky watch setup)`);
      }
      return { ok: !problems.length, problems };
    },
    logsDirExists: () => exists(ld.logsDir),
    notifierPresent: (n) => d.notifierAvailable(n as NotifierBackend),
    fileSize: size,
    tail: async (p, n) =>
      (await fs.promises.readFile(p, "utf8").catch(() => ""))
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .slice(-n),
    stderrLog,
    eventsLog: d.paths.events,
    runningVersion: runningVersion(),
    brewVersion,
  });
  if (opts.json) printJson(d, checks);
  else
    for (const c of checks)
      d.out(`${c.level === "ok" ? "ok  " : c.level}  ${c.name}: ${c.detail}`);
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}

// ---------- pause / resume ----------

const PAUSE_UNIT_MS: Record<string, number> = { h: HOUR, d: 24 * HOUR };

export async function watchPauseCommand(
  opts: { for?: string },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  let until: string | null = null;
  if (opts.for !== undefined) {
    const m = /^(\d+)([hd])$/.exec(opts.for);
    if (!m || Number(m[1]) <= 0)
      throw new Error(`--for expects e.g. 1h, 8h, 1d, 7d: ${opts.for}`);
    until = new Date(
      d.now() + Number(m[1]) * PAUSE_UNIT_MS[m[2]],
    ).toISOString();
  }
  await ensureWatchHome([], d.paths);
  await writePause(d.paths, until);
  await appendEvent(d.paths, {
    at: new Date(d.now()).toISOString(),
    type: "pause",
    until,
  });
  d.out(
    `squeaky watch paused ${until ? `until ${until}` : "until squeaky watch resume"}`,
  );
  return 0;
}

export async function watchResumeCommand(
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  await removePause(d.paths);
  await appendEvent(d.paths, {
    at: new Date(d.now()).toISOString(),
    type: "resume",
  });
  d.out("squeaky watch resumed");
  return 0;
}
