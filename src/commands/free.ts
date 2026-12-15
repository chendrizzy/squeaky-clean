// `squeaky free --need <size>` (disk-watch P4 plan §12): agent-facing. Reports and queues a plan.
// Never approves, never deletes, never opens /dev/tty, never posts a notification.
import * as fs from "fs";
import { config } from "../config";
import type { UserConfig } from "../types";
import { parseSizeToMB } from "./clean";
import { parseDiskWatch, type WatchVolumeConfig } from "../watch/config";
import { realBuildPlan } from "./watch";
import { markIncompleteRuns } from "../watch/audit";
import { fmtGiB } from "../watch/check";
import { ensureWatchHome, peekAgentLock, watchPaths } from "../watch/home";
import type { LockPeek, WatchPaths } from "../watch/home";
import {
  isDeferred,
  pruneQueue,
  putPlan,
  QueueBusyError,
  readQueue,
  withQueueLock,
  writeQueue,
  type AcquireFn,
} from "../watch/queue";
import type { Plan, PlanDrive, PlanItem } from "../watch/types";
import {
  defaultVolumeDeps,
  enumerateVolumes,
  freeBytes,
  type VolumeDeps,
} from "../watch/volumes";

const GiB = 1024 ** 3;
const DEFAULT_TIMEOUT_S = 90;
export const REVIEW_HINT = "squeaky watch review";

export type FreeOutput =
  | { status: "enough"; free: number; need: number }
  | {
      status: "pending-approval";
      id: string;
      canFree: number;
      needsLook: number;
      shortfall: number;
      review: string;
      summary: SummaryRow[];
    }
  | { status: "deferred"; id: string; deferredUntil: string | null }
  | { status: "cannot-free"; reason: string; retry: boolean }
  | { status: "error"; error: string };

export interface SummaryRow {
  cleaner: string;
  tier: string;
  count: number;
  bytes: number;
}

export interface FreeDeps {
  platform: NodeJS.Platform;
  now(): number;
  /** stdout is a terminal: only then may paths be printed */
  isTTY: boolean;
  cwd(): string;
  realpath(p: string): Promise<string>;
  paths: WatchPaths;
  volumes: VolumeDeps;
  loadConfig(): UserConfig;
  /** foreground scan of one drive (proposal.buildPlan); lazy, never in tests */
  buildPlan(
    drive: PlanDrive,
    volume: WatchVolumeConfig,
    user: UserConfig,
  ): Promise<Plan>;
  peekAgent(): Promise<LockPeek>;
  queueAcquire?: AcquireFn;
  /** run-incomplete marking needs the audit file; injected so tests can count it */
  markIncomplete(): Promise<unknown>;
  out(line: string): void;
}

export interface FreeOptions {
  need?: string;
  volume?: string;
  timeout?: string;
  json?: boolean;
}

function resolveDeps(over: Partial<FreeDeps>): FreeDeps {
  const paths = over.paths ?? watchPaths();
  return {
    platform: process.platform,
    now: Date.now,
    isTTY: !!process.stdout.isTTY,
    cwd: () => process.cwd(),
    realpath: (p) => fs.promises.realpath(p),
    paths,
    volumes: defaultVolumeDeps,
    loadConfig: () => config.loadStrict(),
    buildPlan: async (drive, volume, user) => {
      const p = parseDiskWatch(user.diskWatch);
      if (!p.ok) throw new Error(p.error);
      return realBuildPlan(drive, volume, user, p.config);
    },
    peekAgent: () => peekAgentLock(),
    markIncomplete: () => markIncompleteRuns(paths.audit),
    out: (l) => console.log(l),
    ...over,
  };
}

/**
 * `20GiB` → bytes (binary units; one `i` before the unit is dropped). Undefined when unparseable or
 * unitless: a bare `20` would read as MB and an agent meaning GB would get "enough".
 */
export function parseNeed(s: string | undefined): number | undefined {
  if (!s || !/[a-z]$/i.test(s.trim())) return undefined;
  const mb = parseSizeToMB(s.trim().replace(/([kmgt])i(b)$/i, "$1$2"));
  return mb === undefined || !(mb > 0) ? undefined : mb * 1024 * 1024;
}

export function summarize(items: PlanItem[]): SummaryRow[] {
  const rows = new Map<string, SummaryRow>();
  for (const i of items) {
    const k = `${i.cleanerId}\u0000${i.tier}`;
    const r = rows.get(k) ?? {
      cleaner: i.cleanerId,
      tier: i.tier,
      count: 0,
      bytes: 0,
    };
    r.count++;
    r.bytes += i.held ? 0 : i.bytesOnVolume;
    rows.set(k, r);
  }
  return [...rows.values()].sort((a, b) => b.bytes - a.bytes);
}

const EXIT: Record<FreeOutput["status"], number> = {
  enough: 0,
  "pending-approval": 2,
  deferred: 2,
  "cannot-free": 3,
  error: 1,
};

const cannot = (reason: string, retry: boolean): FreeOutput => ({
  status: "cannot-free",
  reason,
  retry,
});

class FreeTimeout extends Error {}

/** Without a TTY no path reaches the output (plan §12): only the error code, or a fixed phrase. */
function errorText(e: unknown, isTTY: boolean): string {
  if (isTTY) return (e as Error).message;
  const code = (e as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
    ? code
    : "unexpected error (run in a terminal for details)";
}

export async function freeCommand(
  opts: FreeOptions,
  over: Partial<FreeDeps> = {},
): Promise<number> {
  const d = resolveDeps(over);
  let res: FreeOutput;
  let plan: Plan | null = null;
  const need = parseNeed(opts.need);
  const timeoutS =
    opts.timeout === undefined ? DEFAULT_TIMEOUT_S : Number(opts.timeout);
  if (need === undefined)
    res = { status: "error", error: `--need expects a size like 20GiB` };
  else if (!(timeoutS > 0))
    res = { status: "error", error: `--timeout expects seconds above 0` };
  else if (d.platform !== "darwin")
    res = {
      status: "error",
      error: "unsupported: squeaky free is macOS-only for now",
    };
  else {
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([
        decideFree(d, opts, need),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new FreeTimeout()), timeoutS * 1000);
        }),
      ]);
      res = r.res;
      plan = r.plan;
    } catch (e) {
      if (e instanceof FreeTimeout) res = cannot("scan-timeout", true);
      else if (e instanceof QueueBusyError) res = cannot("queue-busy", true);
      else res = { status: "error", error: errorText(e, d.isTTY) };
    } finally {
      clearTimeout(timer);
    }
  }
  print(d, res, plan, !!opts.json);
  return EXIT[res.status];
}

async function decideFree(
  d: FreeDeps,
  opts: FreeOptions,
  need: number,
): Promise<{ res: FreeOutput; plan: Plan | null }> {
  const user = d.loadConfig();
  const parsed = parseDiskWatch(user.diskWatch);
  if (!parsed.ok)
    return { res: { status: "error", error: `config invalid` }, plan: null };
  const cfg = parsed.config;

  // The drive holding --volume (else cwd), matched by st_dev.
  const dev = (await d.volumes.lstat(await d.realpath(opts.volume ?? d.cwd())))
    .dev;
  const en = await enumerateVolumes({}, d.volumes);
  const m = en.mounted.find((x) => x.dev === dev && x.uuid);
  const v = m && cfg.volumes.find((x) => x.id === m.uuid);
  if (!m || !v || !cfg.enabled)
    return { res: cannot("not-watched", false), plan: null };
  if (v.level < 2)
    return { res: cannot(`level-${v.level}`, false), plan: null };

  const free = await freeBytes(m.mount, d.volumes);
  if (free === null) return { res: cannot("statfs-failed", true), plan: null };
  if (free >= need)
    return { res: { status: "enough", free, need }, plan: null };

  const now = d.now();
  const lockOpts = { acquire: d.queueAcquire };
  await ensureWatchHome([], d.paths);
  let plan = await withQueueLock(
    d.paths,
    async () => {
      await d.markIncomplete();
      const q = pruneQueue(await readQueue(d.paths, { now }), now, cfg.volumes);
      const pl = q.plans.find((p) => p.drive.uuid === m.uuid);
      if (!pl || isDeferred(pl, now)) return pl ?? null;
      const withNeed = {
        ...pl,
        lastNeed: { bytes: need, at: new Date(now).toISOString() },
      };
      await writeQueue(d.paths, putPlan(q, withNeed));
      return withNeed;
    },
    lockOpts,
  );
  if (plan && isDeferred(plan, now))
    return {
      res: {
        status: "deferred",
        id: plan.planId,
        deferredUntil: plan.deferredUntil,
      },
      plan: null,
    };

  if (!plan) {
    const peek = await d.peekAgent();
    if (peek.state !== "free")
      return { res: cannot("agent-busy", true), plan: null };
    const drive: PlanDrive = {
      uuid: m.uuid!,
      volumeName: m.volumeName,
      mount: m.mount,
      mountRealpath: await d.realpath(m.mount),
      stDev: m.dev,
      containerRef: m.containerRef,
    };
    // the scan runs without queue.lock, so review is never blocked by it
    const built = await d.buildPlan(drive, v, user);
    if (
      built.readyBytes + built.needsLookBytes <
      cfg.defaults.minUsefulGiB * GiB
    )
      return { res: cannot("below-minimum", false), plan: null };
    plan = {
      ...built,
      lastNeed: { bytes: need, at: new Date(d.now()).toISOString() },
    };
    const fresh = plan;
    // the scan ran without queue.lock: a plan queued for this drive meanwhile (a defer, another
    // agent's free) is kept and ours is dropped
    plan = await withQueueLock(
      d.paths,
      async () => {
        const n = d.now();
        const q = pruneQueue(
          await readQueue(d.paths, { now: n }),
          n,
          cfg.volumes,
        );
        const cur = q.plans.find((p) => p.drive.uuid === fresh.drive.uuid);
        if (cur) return cur;
        await writeQueue(d.paths, putPlan(q, fresh));
        return fresh;
      },
      lockOpts,
    );
    if (isDeferred(plan, d.now()))
      return {
        res: {
          status: "deferred",
          id: plan.planId,
          deferredUntil: plan.deferredUntil,
        },
        plan: null,
      };
  }

  const shortfall = need - free;
  if (plan.readyBytes + plan.needsLookBytes < shortfall)
    return { res: cannot("cannot-free", false), plan };
  return {
    res: {
      status: "pending-approval",
      id: plan.planId,
      canFree: plan.readyBytes,
      needsLook: plan.needsLookBytes,
      shortfall,
      review: REVIEW_HINT,
      summary: summarize(plan.items),
    },
    plan,
  };
}

const tilde = (p: string) => {
  const h = process.env.HOME;
  return h && p.startsWith(h + "/") ? "~" + p.slice(h.length) : p;
};

/** Without a TTY: sizes and categories only (cleaner + tier), never a path or a category id. */
function print(d: FreeDeps, res: FreeOutput, plan: Plan | null, json: boolean) {
  if (json) {
    d.out(JSON.stringify(res, null, 2));
    return;
  }
  switch (res.status) {
    case "enough":
      d.out(`enough space: ${fmtGiB(res.free)} free, need ${fmtGiB(res.need)}`);
      return;
    case "deferred":
      d.out(`the owner deferred this drive's plan until ${res.deferredUntil}`);
      return;
    case "error":
      d.out(`error: ${res.error}`);
      return;
    case "cannot-free":
      d.out(
        `cannot free now: ${res.reason}${res.retry ? " (try again later)" : ""}`,
      );
      return;
    case "pending-approval":
      d.out(
        `short by ${fmtGiB(res.shortfall)}: about ${fmtGiB(res.canFree)} ready, ${fmtGiB(res.needsLook)} needs a look.`,
      );
      for (const r of res.summary)
        d.out(`  ${r.cleaner} ${r.tier}: ${r.count} items, ${fmtGiB(r.bytes)}`);
      if (d.isTTY && plan)
        for (const i of [...plan.items]
          .sort((a, b) => b.bytesOnVolume - a.bytesOnVolume)
          .slice(0, 10))
          d.out(
            `    ${tilde(i.paths[0]?.path ?? "")} ${fmtGiB(i.bytesOnVolume)}`,
          );
      d.out(
        `Ask the owner to run: ${REVIEW_HINT}. Then run squeaky free again with the same --need.`,
      );
  }
}
