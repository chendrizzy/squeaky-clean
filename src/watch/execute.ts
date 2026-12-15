// Executor for an approved plan (plan §8). Called only by `watch review` inside withReviewLocks.
import * as fs from "fs";
import * as path from "path";
import { BaseCleaner } from "../cleaners/BaseCleaner";
import { config as userConfig } from "../config";
import type { ApprovedPaths, CleanerModule, SafetyTier } from "../types";
import { WATCH_ALLOWLIST } from "./config";
import { watchPaths } from "./home";
import { checkIdentity, type IdentityDeps } from "./identity";
import { readPause, type PauseInfo } from "./state";
import {
  TEST_DELETE_ROOT_ENV,
  type AuditBody,
  type Plan,
  type PlanItem,
  type PlanPath,
} from "./types";
import { defaultVolumeDeps, freeBytes, type VolumeDeps } from "./volumes";

/** Overrides of clearByCategory known to pass approvedPaths on (plan §8.3). */
export const PASS_THROUGH_OVERRIDES = ["agent-scratch", "project-artifacts"];

const PERMISSION_RE = /EPERM|EACCES|Operation not permitted/;

export interface ApprovedItem {
  key: string;
  /** the tier the owner saw and approved */
  expectedTier: SafetyTier;
}

export interface ExecuteDeps {
  getCleaner(id: string): CleanerModule | undefined;
  lstat(p: string): Promise<{ dev: number; isSymbolicLink(): boolean }>;
  realpath(p: string): Promise<string>;
  readdir(p: string): Promise<string[]>;
  diskutilInfo: IdentityDeps["diskutilInfo"];
  statfs: VolumeDeps["statfs"];
  readPause(now: number): Promise<PauseInfo | null>;
  /** appendAudit under queue.lock; throws on failure */
  audit(body: AuditBody): Promise<unknown>;
  now(): number;
  /**
   * Rescan one cleaner (proposal.revalidate): returns the FRESH items that still match their frozen
   * item (same key, tier, matched, held and path set). Anything missing counts as changed.
   */
  revalidate(frozen: PlanItem[], cleanerId: string): Promise<PlanItem[]>;
  /** console.error lines captured during clearByCategory, and executor warnings */
  errorSink(line: string): void;
  protectedPaths(): string[];
  /** where SIGINT/SIGTERM handlers go (process); installed on entry, removed in finally */
  signals: Pick<NodeJS.EventEmitter, "on" | "off">;
  /** remove the executed plan from queue.json */
  removePlan(planId: string): Promise<void>;
  fsTimeoutMs?: number;
  diskutilTimeoutMs?: number;
}

export interface ExecuteResult {
  executed: string[];
  changed: string[];
  notReached: string[];
  cleared: string[];
  notCleared: string[];
  heldBytes: number;
  aborted?: string;
  statfsBefore: number | null;
  statfsAfter: number | null;
}

const isVitest = () => !!process.env.VITEST;

/** Under vitest every delete target must sit inside the test's registered mkdtemp root (plan §17). */
function assertTestDeleteRoot(paths: string[]): void {
  if (!isVitest()) return;
  const root = process.env[TEST_DELETE_ROOT_ENV];
  if (!root)
    throw new Error(
      `execute.ts under VITEST: register a test root in ${TEST_DELETE_ROOT_ENV}`,
    );
  for (const p of paths) {
    const rel = path.relative(path.resolve(root), path.resolve(p));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel))
      throw new Error(
        `execute.ts under VITEST: target outside test root: ${p}`,
      );
  }
}

function defaultDeps(): Omit<
  ExecuteDeps,
  "audit" | "revalidate" | "removePlan"
> {
  return {
    getCleaner: () => {
      throw new Error("unreachable: getCleaner is resolved in executePlan");
    },
    lstat: (p) => fs.promises.lstat(p),
    realpath: (p) => fs.promises.realpath(p),
    readdir: (p) => fs.promises.readdir(p),
    diskutilInfo: defaultVolumeDeps.diskutilInfo,
    statfs: defaultVolumeDeps.statfs,
    readPause: (now) => readPause(watchPaths(), now),
    now: () => Date.now(),
    errorSink: (line) => process.stderr.write(line + "\n"),
    signals: process,
    protectedPaths: () => userConfig.getProtectedPaths(),
  };
}

type Listing = { kind: "dir"; names: string[] } | { kind: "file" } | null;

async function listing(p: string, deps: ExecuteDeps): Promise<Listing> {
  try {
    return { kind: "dir", names: await deps.readdir(p) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ENOTDIR") return { kind: "file" };
    throw e;
  }
}

/** cleared = none of the names seen before the batch remain (a file: gone). */
async function wasCleared(
  real: string,
  before: Listing,
  deps: ExecuteDeps,
): Promise<boolean> {
  const after = await listing(real, deps).catch(() => before);
  if (after === null) return true;
  if (before === null) return true;
  if (before.kind === "file") return false;
  if (after.kind === "file") return false;
  const left = new Set(after.names);
  return !before.names.some((n) => left.has(n));
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code;

/**
 * Runs the approved items of a frozen plan, one batch per cleaner, with every check of plan §8.2.
 * Required deps: audit, revalidate, removePlan; under VITEST also getCleaner.
 */
export async function executePlan(
  plan: Plan,
  approved: ApprovedItem[],
  opts: { allowManualIds: string[] },
  injected: Partial<ExecuteDeps> &
    Pick<ExecuteDeps, "audit" | "revalidate" | "removePlan">,
): Promise<ExecuteResult> {
  if (!injected.getCleaner && isVitest())
    throw new Error(
      "execute.ts under VITEST: getCleaner must be injected (no real cacheManager in tests)",
    );
  let getCleaner = injected.getCleaner;
  if (!getCleaner) {
    // lazy: the real registry is loaded only outside tests
    const { cacheManager } = await import("../cleaners");
    getCleaner = (id) => cacheManager.getCleaner(id);
  }
  const deps: ExecuteDeps = { ...defaultDeps(), ...injected, getCleaner };

  // Resolve approved items up front: unknown keys or cleaners are a caller bug, nothing runs.
  const byKey = new Map(plan.items.map((i) => [i.key, i]));
  const expected = new Map<string, SafetyTier>();
  const batches = new Map<string, PlanItem[]>();
  for (const a of approved) {
    const item = byKey.get(a.key);
    if (!item) throw new Error(`approved key not in plan: ${a.key}`);
    if (!(WATCH_ALLOWLIST as readonly string[]).includes(item.cleanerId))
      throw new Error(`cleaner not allowlisted: ${item.cleanerId}`);
    expected.set(a.key, a.expectedTier);
    batches.set(item.cleanerId, [...(batches.get(item.cleanerId) ?? []), item]);
  }
  const order = WATCH_ALLOWLIST.filter((id) => batches.has(id));

  const volDeps = { statfs: deps.statfs, fsTimeoutMs: deps.fsTimeoutMs };
  const idDeps: IdentityDeps = {
    lstat: deps.lstat,
    realpath: deps.realpath,
    diskutilInfo: deps.diskutilInfo,
    fsTimeoutMs: deps.fsTimeoutMs,
    diskutilTimeoutMs: deps.diskutilTimeoutMs,
  };

  /** realpath, link state and device of a frozen path are as planned (throws ENOENT when gone). */
  const unchanged = async (p: PlanPath): Promise<boolean> => {
    const real = await deps.realpath(p.path);
    const isLink = (await deps.lstat(p.path)).isSymbolicLink();
    const dev = (await deps.lstat(real)).dev;
    return real === p.real && isLink === p.link && dev === plan.drive.stDev;
  };

  const res: ExecuteResult = {
    executed: [],
    changed: [],
    notReached: [],
    cleared: [],
    notCleared: [],
    heldBytes: 0,
    statfsBefore: null,
    statfsAfter: null,
  };

  let stop: string | null = null;
  const onSignal = () => {
    stop = stop ?? "interrupted by a signal";
  };
  deps.signals.on("SIGINT", onSignal);
  deps.signals.on("SIGTERM", onSignal);
  try {
    res.statfsBefore = await freeBytes(plan.drive.mount, volDeps);
    // Step 2: no run-start record, no delete.
    await deps.audit({
      type: "run-start",
      planId: plan.planId,
      approved: approved.map((a) => a.key),
      allowManualIds: opts.allowManualIds,
      safetyHash: plan.safetyHash,
      statfsBefore: res.statfsBefore,
    });

    for (let b = 0; b < order.length; b++) {
      const cleanerId = order[b];
      const frozen = batches.get(cleanerId)!;
      const abort = (why: string) => {
        res.aborted = why;
      };
      if (stop) {
        abort(stop);
        break;
      }
      const pause = await deps.readPause(deps.now());
      if (pause) {
        abort(`paused by ${pause.by}`);
        break;
      }

      const cleaner = deps.getCleaner(cleanerId);
      if (!cleaner?.clearByCategory) {
        abort(`${cleanerId}: no clearByCategory`);
        break;
      }
      if (
        cleaner.clearByCategory !== BaseCleaner.prototype.clearByCategory &&
        !PASS_THROUGH_OVERRIDES.includes(cleanerId)
      ) {
        abort(
          `${cleanerId}: clearByCategory override not known to honour approvedPaths`,
        );
        break;
      }

      // 4.3 revalidate this cleaner against the frozen items and the approved tiers.
      const fresh = new Map(
        (await deps.revalidate(frozen, cleanerId)).map((i) => [i.key, i]),
      );
      const batchChanged: string[] = [];
      let items = frozen.filter((f) => {
        const ok = fresh.get(f.key)?.tier === expected.get(f.key);
        if (!ok) batchChanged.push(f.key);
        return ok;
      });

      // 4.4 identity before every batch.
      const id = await checkIdentity(plan.drive, idDeps);
      if ("mismatch" in id) {
        res.changed.push(...batchChanged);
        abort(`drive identity: ${id.mismatch}`);
        break;
      }

      // 4.5 per original path: realpath, link state and device unchanged since the plan. The same
      // check runs again inside clearByCategory right before each delete (step 4.7).
      const before = new Map<string, Listing>();
      const gone = new Set<string>();
      let pathAbort: string | null = null;
      for (const item of items) {
        for (const p of item.paths) {
          try {
            if (!(await unchanged(p))) {
              pathAbort = `${p.path} changed since revalidation`;
              break;
            }
            before.set(p.path, await listing(p.real, deps));
          } catch (e) {
            if (codeOf(e) === "ENOENT") gone.add(p.path);
            else {
              pathAbort = `${p.path}: ${(e as Error).message}`;
              break;
            }
          }
        }
        if (pathAbort) break;
      }
      if (pathAbort) {
        res.changed.push(...batchChanged);
        abort(pathAbort);
        break;
      }
      items = items.filter((i) => {
        const left = i.paths.some((p) => !gone.has(p.path));
        if (!left) batchChanged.push(i.key);
        return left;
      });
      res.changed.push(...batchChanged);
      if (items.length === 0) continue;

      const approvedList = items.flatMap((i) =>
        i.paths.filter((p) => !gone.has(p.path)).map((p) => p.path),
      );
      assertTestDeleteRoot([
        ...approvedList,
        ...items.flatMap((i) => i.paths.map((p) => p.real)),
      ]);
      const keys = items.map((i) => i.key);
      const ids = items.map((i) => i.categoryId);

      // 4.6 no batch-start record, no batch.
      try {
        await deps.audit({
          type: "batch-start",
          cleanerId,
          keys,
          approvedPaths: approvedList,
        });
      } catch (e) {
        abort(`batch-start audit failed: ${(e as Error).message}`);
        break;
      }

      // 4.7 delete only approved paths, each re-checked against its frozen state right before the
      // delete (clearByCategory rescans first); capture console.error.
      const approvedSet: ApprovedPaths = new Map(
        items.flatMap((i) =>
          i.paths
            .filter((p) => !gone.has(p.path))
            .map((p) => [p.path, () => unchanged(p)] as const),
        ),
      );
      const captured: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        const line = args
          .map((a) => (a instanceof Error ? `${a.message}` : String(a)))
          .join(" ");
        captured.push(line);
        deps.errorSink(line);
      };
      let result;
      try {
        result = await cleaner.clearByCategory(
          ids,
          false,
          undefined,
          deps.protectedPaths(),
          opts.allowManualIds.filter((x) => ids.includes(x)),
          approvedSet,
        );
      } catch (e) {
        captured.push((e as Error).message);
        result = null;
      } finally {
        console.error = origError;
      }
      res.executed.push(...keys);

      // 4.8 decide per path, then the tripwires. A path the cleaner skipped (its re-check failed) is
      // not-cleared whatever its listing shows now.
      const cleared: string[] = [];
      const notCleared: string[] = [];
      const reported = result ? new Set(result.clearedPaths ?? []) : null;
      for (const item of items)
        for (const p of item.paths) {
          if (gone.has(p.path)) continue;
          ((!reported || reported.has(p.path)) &&
          (await wasCleared(p.real, before.get(p.path) ?? null, deps))
            ? cleared
            : notCleared
          ).push(p.path);
        }
      res.cleared.push(...cleared);
      res.notCleared.push(...notCleared);
      const heldBytes = items
        .filter((i) => i.held)
        .reduce((s, i) => s + i.bytesOnVolume, 0);
      res.heldBytes += heldBytes;

      const perm = captured.find((l) => PERMISSION_RE.test(l));
      const extra = (result?.clearedPaths ?? []).find(
        (p) => !approvedSet.has(p),
      );
      const reason =
        extra !== undefined
          ? "extra-path"
          : perm !== undefined
            ? "permission"
            : null;
      if (reason) {
        const at =
          extra ??
          approvedList.find((p) => perm!.includes(p)) ??
          approvedList[0];
        await deps
          .audit({ type: "batch-abort", cleanerId, reason, path: at })
          .catch((e: Error) =>
            deps.errorSink(`audit batch-abort failed: ${e.message}`),
          );
        abort(`${cleanerId}: ${reason} at ${at}`);
      }

      // 4.9 batch-done, retried once.
      const done: AuditBody = {
        type: "batch-done",
        cleanerId,
        keys,
        cleared,
        notCleared,
        changed: batchChanged,
        heldBytes,
      };
      try {
        await deps.audit(done).catch(() => deps.audit(done));
      } catch (e) {
        deps.errorSink(`audit batch-done failed: ${(e as Error).message}`);
        abort(res.aborted ?? "batch-done audit failed");
      }
      if (res.aborted) break;
    }

    const handled = new Set([...res.executed, ...res.changed]);
    res.notReached = approved.map((a) => a.key).filter((k) => !handled.has(k));
    res.statfsAfter = await freeBytes(plan.drive.mount, volDeps);
    await deps
      .audit({
        type: "run-end",
        planId: plan.planId,
        executed: res.executed,
        changed: res.changed,
        notReached: res.notReached,
        ...(res.aborted ? { aborted: res.aborted } : {}),
        statfsBefore: res.statfsBefore,
        statfsAfter: res.statfsAfter,
      })
      .catch((e: Error) =>
        deps.errorSink(`audit run-end failed: ${e.message}`),
      );
    await deps
      .removePlan(plan.planId)
      .catch((e: Error) =>
        deps.errorSink(`could not remove plan: ${e.message}`),
      );
    return res;
  } finally {
    deps.signals.off("SIGINT", onSignal);
    deps.signals.off("SIGTERM", onSignal);
  }
}
