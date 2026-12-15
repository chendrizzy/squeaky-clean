// queue.json (plan §4): frozen plans, one per drive uuid. Light on purpose: check.ts imports readQueue
// from here, so this module imports no cleaner and no proposal code.
import * as fs from "fs";
import * as path from "path";
import { acquireLock, type LockHandle } from "../ub/lock";
import { defaultAuditDeps, type AuditDeps } from "./audit";
import type { WatchVolumeConfig } from "./config";
import type { WatchPaths } from "./home";
import type { DeferBy, Plan, Queue } from "./types";

export const QUEUE_LOCK = "queue.lock";
export const QUEUE_LOCK_WAIT_MS = 5000;
/** CLI (no TTY) defers allowed in a row before the owner must defer from his own terminal. */
export const MAX_CLI_DEFERS_IN_A_ROW = 2;

export const emptyQueue = (): Queue => ({ version: 1, plans: [] });

/**
 * Missing → empty. Corrupt → renamed to queue.json.corrupt-<ts> (unless dryRun: the background tick only
 * reads), one stderr line, empty. No audit line.
 */
export async function readQueue(
  p: Pick<WatchPaths, "queue">,
  opts: { dryRun?: boolean; now?: number } = {},
): Promise<Queue> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(p.queue, "utf8");
  } catch {
    return emptyQueue();
  }
  try {
    const j = JSON.parse(raw) as Partial<Queue> | null;
    if (j && j.version === 1 && Array.isArray(j.plans))
      return { version: 1, plans: j.plans };
  } catch {
    /* fallthrough */
  }
  if (!opts.dryRun) {
    const dest = `${p.queue}.corrupt-${opts.now ?? Date.now()}`;
    await fs.promises.rename(p.queue, dest).catch(() => undefined);
    process.stderr.write(
      `squeaky watch: queue.json was corrupt; moved to ${dest}\n`,
    );
  }
  return emptyQueue();
}

/**
 * Temp file in the same dir, fsynced, then rename and fsync the dir (not on win32); mode 0600.
 * Throws on failure.
 */
export async function writeQueue(
  p: Pick<WatchPaths, "queue">,
  q: Queue,
  over: Partial<Pick<AuditDeps, "open" | "platform" | "fsyncDir">> = {},
): Promise<void> {
  const deps = { ...defaultAuditDeps(), ...over };
  const dir = path.dirname(p.queue);
  const tmp = path.join(dir, `.queue.json.${process.pid}.tmp`);
  try {
    const fh = await deps.open(tmp, "w", 0o600);
    try {
      await fh.writeFile(JSON.stringify(q, null, 2));
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.promises.rename(tmp, p.queue);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw e;
  }
  if (deps.platform !== "win32")
    await deps.fsyncDir(dir).catch(() => undefined);
}

export const isLive = (plan: Plan, now: number): boolean =>
  Date.parse(plan.expiresAt) > now;

/**
 * Drops expired plans and, when `volumes` is given, plans whose drive is gone from config, is no longer
 * level 2, or now excludes a cleaner the plan holds an item of. No audit line.
 */
export function pruneQueue(
  q: Queue,
  now: number,
  volumes?: Pick<WatchVolumeConfig, "id" | "level" | "excludeCleaners">[],
): Queue {
  const current = (pl: Plan) => {
    if (!volumes) return true;
    const v = volumes.find((x) => x.id === pl.drive.uuid);
    return (
      !!v &&
      v.level === 2 &&
      pl.items.every((i) => !v.excludeCleaners.includes(i.cleanerId))
    );
  };
  return {
    version: 1,
    plans: q.plans.filter((pl) => isLive(pl, now) && current(pl)),
  };
}

/** At most one plan per drive: a newer plan replaces the old one. */
export function putPlan(q: Queue, plan: Plan): Queue {
  return {
    version: 1,
    plans: [...q.plans.filter((pl) => pl.drive.uuid !== plan.drive.uuid), plan],
  };
}

export function removePlan(q: Queue, planId: string): Queue {
  return { version: 1, plans: q.plans.filter((pl) => pl.planId !== planId) };
}

export const findPlan = (q: Queue, planId: string): Plan | undefined =>
  q.plans.find((pl) => pl.planId === planId);

export class QueueBusyError extends Error {
  constructor(lock: string) {
    super(`queue busy: ${lock} is held; try again shortly`);
    this.name = "QueueBusyError";
  }
}

export type AcquireFn = typeof acquireLock;

/** Runs `fn` under queue.lock (5 s wait). Busy → QueueBusyError. Short reads and writes only. */
export async function withQueueLock<T>(
  p: Pick<WatchPaths, "home" | "queueLock">,
  fn: () => Promise<T>,
  opts: { waitMs?: number; acquire?: AcquireFn } = {},
): Promise<T> {
  const lock: LockHandle | null = await (opts.acquire ?? acquireLock)(
    { home: p.home },
    { name: QUEUE_LOCK, waitMs: opts.waitMs ?? QUEUE_LOCK_WAIT_MS },
  );
  if (!lock) throw new QueueBusyError(p.queueLock);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

export class DeferRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeferRefusedError";
  }
}

/**
 * The deferred copy of `plan` (plan §10). A CLI defer (no TTY) is capped at `snoozeHours` and refused as
 * the third in a row; a TTY defer resets the count.
 */
export function deferPlan(
  plan: Plan,
  o: { hours: number; by: DeferBy; now: number; snoozeHours: number },
): Plan {
  let hours = o.hours;
  let inARow = 0;
  if (o.by === "cli") {
    if (plan.cliDefersInARow >= MAX_CLI_DEFERS_IN_A_ROW)
      throw new DeferRefusedError("defer again from your own terminal");
    hours = Math.min(hours, o.snoozeHours);
    inARow = plan.cliDefersInARow + 1;
  }
  return {
    ...plan,
    deferredUntil: new Date(o.now + hours * 3600_000).toISOString(),
    deferredBy: o.by,
    cliDefersInARow: inARow,
  };
}

export const isDeferred = (plan: Plan, now: number): boolean =>
  plan.deferredUntil !== null && Date.parse(plan.deferredUntil) > now;
