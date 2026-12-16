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
  thresholdBytes,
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
import { withCleanLock } from "../ub/cleanLock";
import { AgentHomeError, agentHomeDir } from "../ub/paths";
import {
  appendAudit,
  defaultAuditDeps,
  markIncompleteRuns,
  readAuditTail,
  verifyChain,
  type AuditDeps,
} from "../watch/audit";
import { checkIdentity, type IdentityResult } from "../watch/identity";
import { READY_TIERS } from "../watch/policy";
import {
  DeferRefusedError,
  QueueBusyError,
  deferPlan,
  findPlan,
  isDeferred,
  isLive,
  pruneQueue,
  putPlan,
  readQueue,
  removePlan,
  withQueueLock,
  writeQueue,
  type AcquireFn,
} from "../watch/queue";
import {
  PromptTimeoutError,
  TtyUnavailableError,
  checkAncestry,
  openTty,
  type AncestryResult,
  type TtySession,
} from "../watch/tty";
import type { LockPeek } from "../watch/home";
import type { AuditBody, Plan, PlanDrive, PlanItem } from "../watch/types";
import type { ApprovedItem, ExecuteResult } from "../watch/execute";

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
  /** the --config file in use, else null; the installed agent must read the same file */
  customConfigPath(): string | null;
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
  // ---- P4: review, defer ----
  realpath(p: string): Promise<string>;
  /** foreground scan of one drive into a frozen plan (lazy; refused under vitest) */
  buildPlan(
    drive: PlanDrive,
    volume: WatchVolumeConfig,
    user: UserConfig,
    dw: DiskWatchConfig,
  ): Promise<Plan>;
  /** executePlan with real cleaners (lazy; refused under vitest) */
  runPlan(
    plan: Plan,
    approved: ApprovedItem[],
    allowManualIds: string[],
    io: PlanIO,
  ): Promise<ExecuteResult>;
  ancestry(): Promise<AncestryResult>;
  openTty(): TtySession;
  queueAcquire?: AcquireFn;
  /** agent.lock (withCleanLock, 150 s); throws when busy or the agent home is offline */
  withAgentLock<T>(fn: () => Promise<T>): Promise<T>;
  checkIdentity(drive: PlanDrive): Promise<IdentityResult>;
  auditDeps: AuditDeps;
  peekAgent(): Promise<LockPeek>;
  agentHome(): string;
}

export interface PlanIO {
  /** the drive's volume config, read again per batch (undefined when gone or unreadable) */
  volume(): WatchVolumeConfig | undefined;
  audit(b: AuditBody): Promise<unknown>;
  removePlan(planId: string): Promise<void>;
}

function resolveDeps(over: Partial<WatchCmdDeps>): WatchCmdDeps {
  const d: WatchCmdDeps = {
    platform: process.platform,
    now: Date.now,
    uptimeSec: os.uptime,
    paths: watchPaths(),
    volumes: defaultVolumeDeps,
    loadConfig: () => config.loadStrict(),
    saveDiskWatch: (dw) => config.setPersistent({ diskWatch: dw }),
    customConfigPath: () => config.getCustomConfigPath(),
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
    realpath: (p) => fs.promises.realpath(p),
    buildPlan: realBuildPlan,
    runPlan: realRunPlan,
    ancestry: () => checkAncestry(),
    openTty: () => openTty(),
    withAgentLock: (fn) => withCleanLock(fn, REVIEW_LOCK_WAIT_MS),
    checkIdentity: (drive) => checkIdentity(drive),
    auditDeps: defaultAuditDeps(),
    peekAgent: () => peekAgentLock(),
    agentHome: agentHomeDir,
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
  const queue = await readQueue(d.paths, { dryRun: true, now });
  const lastRun = await readAuditTail(d.paths.audit, d.auditDeps)
    .then((es) => es.filter((e) => e.type === "run-end").pop() ?? null)
    .catch(() => null);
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
    const pl = queue.plans.find((x) => x.drive.uuid === v.id && isLive(x, now));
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
      plan: pl
        ? {
            id: pl.planId,
            readyBytes: pl.readyBytes,
            needsLookBytes: pl.needsLookBytes,
            createdAt: pl.createdAt,
            expiresAt: pl.expiresAt,
            deferredUntil: isDeferred(pl, now) ? pl.deferredUntil : null,
            deferredBy: isDeferred(pl, now) ? pl.deferredBy : null,
            lastNeed: pl.lastNeed,
          }
        : null,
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
    lastRun:
      lastRun?.type === "run-end"
        ? {
            at: lastRun.ts,
            items: lastRun.executed.length,
            freedBytes:
              lastRun.statfsBefore !== null && lastRun.statfsAfter !== null
                ? lastRun.statfsAfter - lastRun.statfsBefore
                : null,
            aborted: lastRun.aborted ?? null,
          }
        : null,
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
  if (header.lastRun)
    d.out(
      `last run: ${header.lastRun.at.slice(0, 16)}, ${header.lastRun.items} items, free space ${header.lastRun.freedBytes === null ? "unknown" : `${header.lastRun.freedBytes >= 0 ? "+" : "-"}${fmtGiB(Math.abs(header.lastRun.freedBytes))}`} (statfs)${header.lastRun.aborted ? `, stopped: ${header.lastRun.aborted}` : ""}`,
    );
  for (const r of rows) {
    const est = r.estimate
      ? `${r.estimate.partial ? "at least " : "about "}${fmtGiB(r.estimate.bytes)} (${fmtAge(now - Date.parse(r.estimate.measuredAt))} ago)`
      : "not measured";
    const where =
      r.presence === "offline"
        ? `offline${r.lastSeenAt ? `, last seen ${r.lastSeenAt.slice(0, 10)}` : ""}`
        : r.presence;
    d.out(
      `  ${r.name} (${r.id.slice(0, 8)}): ${where}, ${r.freeBytes === null ? "free unknown" : `${fmtGiB(r.freeBytes)} free`}, minimum ${r.thresholdBytes ? fmtGiB(r.thresholdBytes) : "?"}, ${r.status}, level ${r.level === 2 ? "ask" : r.level}, estimate ${est}, last notified ${r.lastNotifiedAt ?? "never"}${r.nextAllowedAt ? `, next ${r.nextAllowedAt}` : ""}${r.scan ? ` - ${r.scan}` : ""}`,
    );
  }
  for (const r of rows) {
    if (r.level !== 2) continue;
    const p = r.plan;
    d.out(
      !p
        ? `    plan: no plan`
        : p.deferredUntil
          ? `    plan ${p.id.slice(0, 8)}: deferred by ${p.deferredBy} until ${p.deferredUntil}`
          : `    plan ${p.id.slice(0, 8)}: ready ${fmtGiB(p.readyBytes)}, needs a look ${fmtGiB(p.needsLookBytes)}, made ${fmtAge(now - Date.parse(p.createdAt))} ago, expires in ${fmtAge(Date.parse(p.expiresAt) - now)}`,
    );
    if (p?.lastNeed)
      d.out(
        `    last need: ${fmtGiB(p.lastNeed.bytes)} at ${p.lastNeed.at.slice(0, 16)}`,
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
    "squeaky watch checks free space every 5 minutes and posts a notification when a drive is under its minimum. It never cleans on its own: at level 2 (ask first) you approve each clean in squeaky watch review. macOS will show a 'Background Items Added' banner when the agent is installed.",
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
  if (opts.level !== undefined && !["0", "1", "2"].includes(opts.level))
    throw new Error(
      "--level must be 0, 1 or 2 (3-4 arrive with later releases)",
    );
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

  // 2. level for drives that have none yet; existing drives keep theirs
  let newLevel: 0 | 1 | 2 | undefined;
  if (interactive && opts.level === undefined && chosen.some((c) => !c.prev)) {
    const r = await d.prompt([
      {
        type: "list",
        name: "level",
        message: "What should squeaky do when a new drive runs low?",
        choices: [
          {
            name: "Ask first: list what can be freed; you approve it in squeaky watch review",
            value: 2,
          },
          { name: "Notify only", value: 1 },
          { name: "Watch only (status, no notification)", value: 0 },
        ],
        default: 0,
      },
    ]);
    newLevel = r.level;
  }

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
        : (c.prev?.level ?? newLevel ?? 1)) as 0 | 1 | 2,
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
  return buildPlist(
    watchSpec(
      r,
      os.homedir(),
      d.launchd().logsDir,
      d.customConfigPath() ?? undefined,
    ),
  );
}

async function doInstall(d: WatchCmdDeps): Promise<number> {
  const rt = d.runtime();
  const ld = d.launchd();
  const spec = watchSpec(
    resolveRuntime(rt.execPath, rt.cliPath),
    os.homedir(),
    ld.logsDir,
    d.customConfigPath() ?? undefined,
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
    now: d.now,
    readAudit: async () => {
      const text = await fs.promises
        .readFile(d.paths.audit, "utf8")
        .catch(() => null);
      return text === null ? null : { text, size: Buffer.byteLength(text) };
    },
    verifyAudit: (text) => {
      const c = verifyChain(text);
      // doctor wants the entries themselves (run-start without run-end); verified lines only
      const entries = text
        .split("\n")
        .slice(0, c.entries)
        .map((l) => JSON.parse(l) as { type: string; planId?: string });
      return { ...c, entries };
    },
    readQueue: () =>
      fs.promises.readFile(d.paths.queue, "utf8").catch(() => null),
    agentHome: async () => {
      const p = d.agentHome();
      const reachable = await fs.promises.stat(p).then(
        (st) => st.isDirectory(),
        () => false,
      );
      return { path: p, reachable };
    },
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

// ---------- review / defer (P4 plan §7, §10) ----------

/** review waits this long for agent.lock (clean, auto or UB thinning) after the confirmation */
export const REVIEW_LOCK_WAIT_MS = 150_000;
const TOP_ITEMS = 15;
/** most rows in one checkbox (plan §7 step 7) */
export const MAX_PICK_ROWS = 50;
const REST = "\u0000rest";
const DEFER_UNIT_H: Record<string, number> = { h: 1, d: 24 };
const MAX_DEFER_H = 168;

const refuseUnderTests = (what: string) => {
  if (process.env.VITEST)
    throw new Error(
      `tests must inject ${what} (no real cleaners under vitest)`,
    );
};

/** proposal.buildPlan with the real cleaners. */
export async function realBuildPlan(
  drive: PlanDrive,
  volume: WatchVolumeConfig,
  user: UserConfig,
  dw: DiskWatchConfig,
): Promise<Plan> {
  refuseUnderTests("buildPlan");
  const [{ cacheManager }, proposal, policy] = await Promise.all([
    import("../cleaners"),
    import("../watch/proposal"),
    import("../watch/policy"),
  ]);
  return proposal.buildPlan(
    drive,
    volume,
    policy.safetyHash(user, dw),
    proposal.proposalDeps((id) => cacheManager.getCleaner(id)),
  );
}

/** executePlan with the real cleaners; revalidation rebuilds each cleaner's items with proposal code. */
async function realRunPlan(
  plan: Plan,
  approved: ApprovedItem[],
  allowManualIds: string[],
  io: PlanIO,
): Promise<ExecuteResult> {
  refuseUnderTests("runPlan");
  const [{ cacheManager }, proposal, { executePlan }] = await Promise.all([
    import("../cleaners"),
    import("../watch/proposal"),
    import("../watch/execute"),
  ]);
  const getCleaner = (id: string) => cacheManager.getCleaner(id);
  const pd = { ...proposal.proposalDeps(getCleaner), drive: plan.drive };
  return executePlan(
    plan,
    approved,
    { allowManualIds },
    {
      getCleaner,
      audit: io.audit,
      removePlan: io.removePlan,
      // kept frozen items have the fresh tier, so the executor's tier check reads them as fresh;
      // a cleaner excluded (or the drive taken off level 2) since approval keeps nothing
      revalidate: async (frozen, id) => {
        const v = io.volume();
        if (!v || v.level !== 2 || !proposal.planCleanersFor(v).includes(id))
          return [];
        return (await proposal.revalidate(frozen, id, pd)).kept;
      },
    },
  );
}

/** `~` for home, middle-elided to `max` chars. */
export function shortPath(p: string, max = 60): string {
  const h = os.homedir();
  const s = h && p.startsWith(h + "/") ? "~" + p.slice(h.length) : p;
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  return s.slice(0, head) + "…" + s.slice(s.length - (max - 1 - head));
}

const byBytes = (a: PlanItem, b: PlanItem) => b.bytesOnVolume - a.bytesOnVolume;
/** Ready from the tier itself, never from the `group` label stored in queue.json. */
const isReady = (i: PlanItem) =>
  (READY_TIERS as readonly string[]).includes(i.tier) && i.matched;
const countBytes = (items: PlanItem[]) =>
  items.reduce((s, i) => s + (i.held ? 0 : i.bytesOnVolume), 0);

interface PickGroup {
  id: string;
  ready: boolean;
  items: PlanItem[];
  bytes: number;
}

/** cleaner + tier groups, ready first, then by bytes. */
export function groupsOf(items: PlanItem[]): PickGroup[] {
  const m = new Map<string, PickGroup>();
  for (const i of items) {
    const id = `${i.cleanerId} ${i.tier}${i.held ? " (held)" : ""}`;
    const g = m.get(id) ?? {
      id,
      ready: isReady(i),
      items: [],
      bytes: 0,
    };
    g.items.push(i);
    m.set(id, g);
  }
  return [...m.values()]
    .map((g) => ({
      ...g,
      items: g.items.sort(byBytes),
      bytes: countBytes(g.items),
    }))
    .sort((a, b) => Number(b.ready) - Number(a.ready) || b.bytes - a.bytes);
}

const tierNote = (g: PickGroup) =>
  g.id.endsWith("(held)")
    ? "held: frees 0 now (until the trash purge)"
    : g.ready
      ? "ready"
      : g.id.endsWith("manual")
        ? "manual: needs a look"
        : "caution: needs a look";

function showPlan(
  s: TtySession,
  plan: Plan,
  head: { name: string; free: number | null; threshold: number | null },
  now: number,
): void {
  s.print(
    `${head.name}: ${head.free === null ? "free unknown" : `${fmtGiB(head.free)} free`}, minimum ${head.threshold === null ? "?" : fmtGiB(head.threshold)}. Plan ${plan.planId.slice(0, 8)}, made ${fmtAge(now - Date.parse(plan.createdAt))} ago.`,
  );
  for (const g of groupsOf(plan.items))
    s.print(
      `  ${g.id}: ${g.items.length} items, about ${fmtGiB(g.bytes)} - ${tierNote(g)}`,
    );
  const top = [...plan.items].sort(byBytes);
  for (const i of top.slice(0, TOP_ITEMS))
    s.print(
      `    ${i.tier} ${i.cleanerId} ${i.name} ${shortPath(i.paths[0]?.path ?? "")} about ${fmtGiB(i.bytesOnVolume)}`,
    );
  if (top.length > TOP_ITEMS) s.print(`    …${top.length - TOP_ITEMS} more`);
  s.print(
    `${plan.excludedCount} folders not offered (unmatched, duplicate id or on another drive)${plan.partial ? "; partial scan" : ""}`,
  );
}

type Choice =
  | { kind: "approve"; items: PlanItem[] }
  | { kind: "defer"; hours: number }
  | { kind: "cancel" };

async function choose(
  s: TtySession,
  plan: Plan,
  snoozeHours: number,
): Promise<Choice> {
  const ready = plan.items.filter(isReady);
  const { action } = await s.prompt<{ action: string }>([
    {
      type: "list",
      name: "action",
      message: "What now?",
      choices: [
        ...(ready.length
          ? [
              {
                name: `Approve all ready (${ready.length} items)`,
                value: "all",
              },
            ]
          : []),
        { name: "Pick", value: "pick" },
        { name: "Defer", value: "defer" },
        { name: "Cancel", value: "cancel" },
      ],
    },
  ]);
  if (action === "all") return { kind: "approve", items: ready };
  if (action === "pick") return { kind: "approve", items: await pick(s, plan) };
  if (action !== "defer") return { kind: "cancel" };
  const hours = [...new Set([1, snoozeHours, 24, 168])];
  const r = await s.prompt<{ hours: number }>([
    {
      type: "list",
      name: "hours",
      message: "Defer for how long?",
      choices: hours.map((h) => ({
        name: h % 24 === 0 ? `${h / 24}d` : `${h}h`,
        value: h,
      })),
      default: hours.indexOf(snoozeHours),
    },
  ]);
  return { kind: "defer", hours: r.hours };
}

/** Two levels: groups (ready pre-ticked, needs-look never), then single items of expanded groups. */
async function pick(s: TtySession, plan: Plan): Promise<PlanItem[]> {
  const groups = groupsOf(plan.items);
  const { picked } = await s.prompt<{ picked: string[] }>([
    {
      type: "checkbox",
      name: "picked",
      message: "Tick what to delete (tick 'expand' to pick single items)",
      choices: groups.flatMap((g) => [
        {
          name: `${g.id}: ${g.items.length} items, about ${fmtGiB(g.bytes)}`,
          value: `g:${g.id}`,
          checked: g.ready,
        },
        { name: `   expand ${g.id}`, value: `x:${g.id}`, checked: false },
      ]),
    },
  ]);
  const out: PlanItem[] = [];
  for (const g of groups) {
    const ticked = picked.includes(`g:${g.id}`);
    if (!picked.includes(`x:${g.id}`)) {
      if (ticked) out.push(...g.items);
      continue;
    }
    const top = g.items.slice(0, MAX_PICK_ROWS);
    const rest = g.items.slice(MAX_PICK_ROWS);
    const { keys } = await s.prompt<{ keys: string[] }>([
      {
        type: "checkbox",
        name: "keys",
        message: `${g.id}: pick items`,
        choices: [
          ...top.map((i) => ({
            name: `${i.name} ${shortPath(i.paths[0]?.path ?? "")} about ${fmtGiB(i.bytesOnVolume)}`,
            value: i.key,
            checked: ticked,
          })),
          ...(rest.length
            ? [
                {
                  name: `rest of group (${rest.length} items)`,
                  value: REST,
                  checked: ticked,
                },
              ]
            : []),
        ],
      },
    ]);
    out.push(...top.filter((i) => keys.includes(i.key)));
    if (keys.includes(REST)) out.push(...rest);
  }
  return out;
}

/** Fat-finger guard (the security boundary is the ancestry check and /dev/tty). */
async function confirmDelete(
  s: TtySession,
  plan: Plan,
  items: PlanItem[],
): Promise<"yes" | "no" | "failed"> {
  const look = items.filter((i) => !isReady(i)).length;
  if (!look) {
    const { a } = await s.prompt<{ a: string }>([
      {
        type: "input",
        name: "a",
        message: `Delete ${items.length} items (${fmtGiB(countBytes(items))} on this drive)? [y/N]`,
      },
    ]);
    return /^y(es)?$/i.test((a ?? "").trim()) ? "yes" : "no";
  }
  const want = plan.drive.volumeName.trim().normalize("NFC");
  for (let t = 0; t < 3; t++) {
    const { a } = await s.prompt<{ a: string }>([
      {
        type: "input",
        name: "a",
        message: `Type the drive name "${plan.drive.volumeName}" to delete ${items.length} items, ${look} of them need-a-look:`,
      },
    ]);
    if ((a ?? "").trim().normalize("NFC") === want) return "yes";
    s.print("That is not the drive name.");
  }
  return "failed";
}

/** Exact plan id, or a unique prefix of a live plan's id. */
function matchPlan(plans: Plan[], id: string, now: number): Plan | undefined {
  const live = plans.filter((p) => isLive(p, now));
  const exact = live.find((p) => p.planId === id);
  if (exact) return exact;
  const pre = live.filter((p) => p.planId.startsWith(id));
  return pre.length === 1 ? pre[0] : undefined;
}

function parseDeferHours(s: string | undefined, dflt: number): number {
  if (s === undefined) return dflt;
  const m = /^(\d+)([hd])$/.exec(s);
  const h = m ? Number(m[1]) * DEFER_UNIT_H[m[2]] : 0;
  if (!(h > 0) || h > MAX_DEFER_H)
    throw new Error(`--for expects e.g. 1h, 4h, 1d, 7d: ${s}`);
  return h;
}

export async function watchReviewCommand(
  planId: string | undefined,
  opts: { dryRun?: boolean },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  // Steps 2-3: who is asking, and where the answers come from. stdin/stdout never carry answers.
  const anc = await d.ancestry();
  if (!anc.ok) {
    printError(
      `watch review must be run by you in your own terminal, not under ${anc.name}.`,
    );
    return 1;
  }
  let s: TtySession;
  try {
    s = d.openTty();
  } catch (e) {
    printError(
      e instanceof TtyUnavailableError
        ? e.message
        : "watch review needs a terminal. Run it yourself in Terminal.",
    );
    return 1;
  }
  try {
    return await review(d, s, planId, !!opts.dryRun);
  } catch (e) {
    if (e instanceof PromptTimeoutError) {
      s.print("No answer within 10 minutes; cancelled. Nothing changed.");
      return 1;
    }
    if (e instanceof QueueBusyError) {
      printError(e.message);
      return 1;
    }
    throw e;
  } finally {
    s.close();
  }
}

async function review(
  d: WatchCmdDeps,
  s: TtySession,
  planIdArg: string | undefined,
  dryRun: boolean,
): Promise<number> {
  // 4. config
  let user: UserConfig;
  try {
    user = d.loadConfig();
  } catch (e) {
    printError(`config unreadable: ${(e as Error).message}`);
    return 1;
  }
  const parsed = parseDiskWatch(user.diskWatch);
  if (!parsed.ok) {
    printError(`config invalid: ${parsed.error}`);
    return 1;
  }
  const cfg = parsed.config;
  const now = d.now();
  const lock = { acquire: d.queueAcquire };

  // 5. pick or build the plan; queue.lock only for the short read (none in a dry run: it writes nothing)
  const readQ = async () =>
    pruneQueue(await readQueue(d.paths, { dryRun, now }), now, cfg.volumes);
  let queue;
  if (dryRun) queue = await readQ();
  else {
    await ensureWatchHome([], d.paths);
    queue = await withQueueLock(
      d.paths,
      async () => {
        await markIncompleteRuns(d.paths.audit, d.auditDeps);
        return readQ();
      },
      lock,
    );
  }
  const en = await enumerateVolumes({}, d.volumes);
  const mountedOf = (uuid: string) => en.mounted.find((m) => m.uuid === uuid);

  type Option = { name: string; plan?: Plan; build?: WatchVolumeConfig };
  const options: Option[] = queue.plans.map((p) => ({
    name: `${p.drive.volumeName}: plan ${p.planId.slice(0, 8)}, ready ${fmtGiB(p.readyBytes)}, made ${fmtAge(now - Date.parse(p.createdAt))} ago${isDeferred(p, now) ? `, deferred until ${p.deferredUntil}` : ""}`,
    plan: p,
  }));
  if (planIdArg === undefined)
    for (const v of cfg.volumes) {
      const m = mountedOf(v.id);
      if (v.level !== 2 || !m || queue.plans.some((p) => p.drive.uuid === v.id))
        continue;
      const free = await freeBytes(m.mount, d.volumes);
      if (free !== null && free < thresholdBytes(v, m.totalBytes))
        options.push({
          name: `${m.volumeName}: ${fmtGiB(free)} free, no plan yet (scan it)`,
          build: v,
        });
    }

  let opt: Option | undefined;
  if (planIdArg !== undefined) {
    const p = matchPlan(queue.plans, planIdArg, now);
    if (!p) {
      printError(`no live plan ${planIdArg}`);
      return 1;
    }
    opt = { name: p.planId, plan: p };
  } else if (options.length === 0) {
    s.print("Nothing to review: no plan, and no level-2 drive is low.");
    return 0;
  } else if (options.length === 1) opt = options[0];
  else {
    const r = await s.prompt<{ i: number }>([
      {
        type: "list",
        name: "i",
        message: "Which drive?",
        choices: options.map((o, i) => ({ name: o.name, value: i })),
      },
    ]);
    opt = options[r.i];
  }

  let plan: Plan;
  if (opt.plan) plan = opt.plan;
  else {
    const v = opt.build!;
    const m = mountedOf(v.id)!;
    s.print(`Scanning ${m.volumeName} (read only)…`);
    plan = await d.buildPlan(
      {
        uuid: v.id,
        volumeName: m.volumeName,
        mount: m.mount,
        mountRealpath: await d.realpath(m.mount),
        stDev: m.dev,
        containerRef: m.containerRef,
      },
      v,
      user,
      cfg,
    );
    if (
      plan.readyBytes + plan.needsLookBytes <
      cfg.defaults.minUsefulGiB * GiB
    ) {
      s.print(
        `Nothing safe to free on ${m.volumeName} (under ${cfg.defaults.minUsefulGiB} GiB).`,
      );
      return 0;
    }
    if (!dryRun) {
      // the scan ran without queue.lock: a plan queued for this drive meanwhile wins over ours
      const built = plan;
      plan = await withQueueLock(
        d.paths,
        async () => {
          const q = await readQ();
          const cur = q.plans.find((p) => p.drive.uuid === built.drive.uuid);
          if (cur) return cur;
          await writeQueue(d.paths, putPlan(q, built));
          return built;
        },
        lock,
      );
    }
  }

  // 6. show
  const v = cfg.volumes.find((x) => x.id === plan.drive.uuid);
  const m = mountedOf(plan.drive.uuid);
  showPlan(
    s,
    plan,
    {
      name:
        plan.drive.volumeName +
        (v?.label && v.label !== plan.drive.volumeName ? ` [${v.label}]` : ""),
      free: m ? await freeBytes(m.mount, d.volumes) : null,
      threshold: v && m ? thresholdBytes(v, m.totalBytes) : null,
    },
    now,
  );

  // 7. choose
  const c = await choose(s, plan, cfg.defaults.snoozeHours);
  if (c.kind === "cancel") {
    s.print("Cancelled. Nothing changed.");
    return 0;
  }
  if (c.kind === "defer") {
    if (dryRun) {
      s.print(`Dry run: would defer for ${c.hours} h. Nothing written.`);
      return 0;
    }
    const until = await withQueueLock(
      d.paths,
      async () => {
        const q = await readQueue(d.paths, { now });
        const cur = findPlan(q, plan.planId);
        if (!cur) return null;
        const next = deferPlan(cur, {
          hours: c.hours,
          by: "tty",
          now,
          snoozeHours: cfg.defaults.snoozeHours,
        });
        await writeQueue(d.paths, putPlan(q, next));
        await appendAudit(
          d.paths.audit,
          {
            type: "defer",
            planId: cur.planId,
            until: next.deferredUntil!,
            by: "tty",
          },
          d.auditDeps,
        );
        return next.deferredUntil;
      },
      lock,
    );
    s.print(
      until
        ? `Deferred until ${until}.`
        : "The plan is gone; nothing deferred.",
    );
    return until ? 0 : 1;
  }
  const items = c.items;
  if (!items.length) {
    s.print("Nothing ticked. Nothing changed.");
    return 0;
  }

  // 8. confirm
  const ok = await confirmDelete(s, plan, items);
  if (ok !== "yes") {
    s.print("Cancelled. Nothing changed.");
    return ok === "failed" ? 1 : 0;
  }
  if (dryRun) {
    s.print("Dry run: would delete");
    for (const i of items)
      for (const p of i.paths) s.print(`  ${i.tier} ${shortPath(p.path, 200)}`);
    s.print("Nothing written.");
    return 0;
  }

  const approved: ApprovedItem[] = items.map((i) => ({
    key: i.key,
    expectedTier: i.tier,
  }));
  const allowManualIds = items
    .filter((i) => i.tier === "manual")
    .map((i) => i.categoryId);

  // 9. locks only now: agent.lock, then queue.lock
  const holder = await d.peekAgent().catch(() => null);
  if (holder?.state === "busy")
    s.print(
      `waiting for agent.lock (held by run ${holder.holder.runId}, pid ${holder.holder.pid}), up to ${REVIEW_LOCK_WAIT_MS / 1000} s…`,
    );
  let entered = false;
  let result: ExecuteResult | number;
  try {
    result = await d.withAgentLock(async () => {
      entered = true;
      return withQueueLock(
        d.paths,
        () => runLocked(d, s, plan, approved, allowManualIds),
        lock,
      );
    });
  } catch (e) {
    if (entered) throw e;
    if (e instanceof AgentHomeError || (e as NodeJS.ErrnoException).code)
      printError(
        `agent home ${d.agentHome()} is offline (is BOLT mounted?): ${(e as Error).message}`,
      );
    else {
      const peek = await d.peekAgent().catch(() => null);
      printError(
        peek?.state === "busy"
          ? `agent busy: run ${peek.holder.runId} (pid ${peek.holder.pid}) holds agent.lock; try again when it finishes`
          : (e as Error).message,
      );
    }
    return 1;
  }
  if (typeof result === "number") return result;

  // 12. summary
  const r = result;
  const delta =
    r.statfsBefore !== null && r.statfsAfter !== null
      ? `${fmtGiB(r.statfsBefore)} → ${fmtGiB(r.statfsAfter)} free`
      : "free space unknown";
  s.print(
    `Cleared ${r.cleared.length} folders, not cleared ${r.notCleared.length}, dropped as changed ${r.changed.length}, not reached ${r.notReached.length}. Held ${fmtGiB(r.heldBytes)}. ${delta} (statfs).`,
  );
  if (r.aborted) s.print(`Stopped: ${r.aborted}`);
  return r.aborted ? 1 : 0;
}

/** Under both locks: the plan must be unchanged, the drive the same; then approve and execute. */
async function runLocked(
  d: WatchCmdDeps,
  s: TtySession,
  plan: Plan,
  approved: ApprovedItem[],
  allowManualIds: string[],
): Promise<ExecuteResult | number> {
  const now = d.now();
  // config read again under the locks: a drive set below level 2, or a cleaner excluded, since the
  // pick drops the plan
  const parsed = parseDiskWatch(d.loadConfig().diskWatch);
  if (!parsed.ok) {
    s.print(`config invalid: ${parsed.error}; nothing run.`);
    return 1;
  }
  const volumes = parsed.config.volumes;
  const q = await readQueue(d.paths, { now });
  const cur = findPlan(pruneQueue(q, now, volumes), plan.planId);
  // a deferred plan is refused, and a defer made since the pick also counts as a change (plan §7 step 9)
  if (
    !cur ||
    isDeferred(cur, now) ||
    cur.deferredUntil !== plan.deferredUntil
  ) {
    s.print("The plan changed; run squeaky watch review again.");
    return 1;
  }
  const text = await fs.promises
    .readFile(d.paths.audit, "utf8")
    .catch(() => "");
  const chain = verifyChain(text);
  if (!chain.ok)
    s.print(
      `warning: audit.jsonl chain is broken at seq ${chain.brokenAt}; continuing (see squeaky watch doctor).`,
    );
  // 10. identity
  const id = await d.checkIdentity(cur.drive);
  if ("mismatch" in id) {
    await writeQueue(d.paths, removePlan(q, cur.planId));
    s.print(
      `The drive changed or was unmounted since the plan (${id.mismatch}); plan dropped.`,
    );
    return 1;
  }
  const audit = (b: AuditBody) => appendAudit(d.paths.audit, b, d.auditDeps);
  await audit({
    type: "approve",
    planId: cur.planId,
    keys: approved.map((a) => a.key),
    safetyHash: cur.safetyHash,
    by: "tty",
  });
  // 11. execute
  return d.runPlan(cur, approved, allowManualIds, {
    volume: () => {
      const p = parseDiskWatch(d.loadConfig().diskWatch);
      return p.ok
        ? p.config.volumes.find((v) => v.id === cur.drive.uuid)
        : undefined;
    },
    audit,
    removePlan: async (planId) =>
      writeQueue(
        d.paths,
        removePlan(await readQueue(d.paths, { now: d.now() }), planId),
      ),
  });
}

export async function watchDeferCommand(
  planId: string,
  opts: { for?: string },
  over: Partial<WatchCmdDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  if (!macOnly(d)) return 1;
  const parsed = parseDiskWatch(d.loadConfig().diskWatch);
  if (!parsed.ok) {
    printError(`config invalid: ${parsed.error}`);
    return 1;
  }
  const snooze = parsed.config.defaults.snoozeHours;
  const hours = parseDeferHours(opts.for, snooze);
  const now = d.now();
  try {
    const until = await withQueueLock(
      d.paths,
      async () => {
        const q = await readQueue(d.paths, { now });
        const pl = matchPlan(q.plans, planId, now);
        if (!pl) return null;
        // `watch defer` cannot tell the owner from an agent, so it is always the capped path:
        // snoozeHours, 2 in a row (plan §10). Longer defers go through review.
        const next = deferPlan(pl, {
          hours,
          by: "cli",
          now,
          snoozeHours: snooze,
        });
        await writeQueue(d.paths, putPlan(q, next));
        await appendAudit(
          d.paths.audit,
          {
            type: "defer",
            planId: pl.planId,
            until: next.deferredUntil!,
            by: "cli",
          },
          d.auditDeps,
        );
        return next.deferredUntil;
      },
      { acquire: d.queueAcquire },
    );
    if (!until) {
      printError(`no live plan ${planId}`);
      return 1;
    }
    d.out(`plan ${planId.slice(0, 8)} deferred until ${until}`);
    return 0;
  } catch (e) {
    if (e instanceof DeferRefusedError || e instanceof QueueBusyError) {
      printError(e.message);
      return 3;
    }
    throw e;
  }
}
