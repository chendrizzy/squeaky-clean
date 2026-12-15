// Shared P4 types (plan §5, §11). Types only: safe for check.ts and the background tick to import.
import type { SafetyTier } from "../types";

/** Plans expire 24 h after they are built (hard-coded, plan §4). */
export const PLAN_TTL_MS = 24 * 60 * 60 * 1000;

/** Env var a test sets to its own mkdtemp root; under VITEST, execute.ts refuses delete targets outside it. */
export const TEST_DELETE_ROOT_ENV = "SQUEAKY_TEST_DELETE_ROOT";

export type PlanGroup = "ready" | "needs-look";
export type Classification = PlanGroup | "excluded";
export type DeferBy = "tty" | "cli";

export interface PlanPath {
  path: string;
  real: string;
  dev: number;
  /** lstat(path).isSymbolicLink() when the plan was built */
  link: boolean;
}

export interface PlanItem {
  /** `${cleanerId}\u0000${categoryId}`, unique in the plan */
  key: string;
  cleanerId: string;
  categoryId: string;
  name: string;
  tier: SafetyTier;
  matched: boolean;
  group: PlanGroup;
  held: boolean;
  /** sorted by path */
  paths: PlanPath[];
  sizeBytes: number;
  bytesOnVolume: number;
}

export interface PlanDrive {
  uuid: string;
  volumeName: string;
  mount: string;
  mountRealpath: string;
  stDev: number;
  containerRef: string | null;
}

export interface Plan {
  /** newRunId() (ub/lock.ts) */
  planId: string;
  createdAt: string;
  /** createdAt + PLAN_TTL_MS */
  expiresAt: string;
  drive: PlanDrive;
  /** §6, recorded only */
  safetyHash: string;
  partial: boolean;
  items: PlanItem[];
  excludedCount: number;
  /** Σ bytesOnVolume of ready, not held */
  readyBytes: number;
  /** Σ bytesOnVolume of needs-look, not held */
  needsLookBytes: number;
  deferredUntil: string | null;
  deferredBy: DeferBy | null;
  /** reset by a TTY defer or a run */
  cliDefersInARow: number;
  lastNeed: { bytes: number; at: string } | null;
}

/** queue.json: at most one plan per drive uuid. */
export interface Queue {
  version: 1;
  plans: Plan[];
}

export const itemKey = (cleanerId: string, categoryId: string): string =>
  `${cleanerId}\u0000${categoryId}`;

// ---- audit.jsonl (§11) ----

export type AuditBody =
  | {
      type: "approve";
      planId: string;
      keys: string[];
      safetyHash: string;
      by: "tty";
    }
  | { type: "defer"; planId: string; until: string; by: DeferBy }
  | {
      type: "run-start";
      planId: string;
      approved: string[];
      allowManualIds: string[];
      safetyHash: string;
      statfsBefore: number | null;
    }
  | {
      type: "batch-start";
      cleanerId: string;
      keys: string[];
      approvedPaths: string[];
    }
  | {
      type: "batch-done";
      cleanerId: string;
      keys: string[];
      cleared: string[];
      notCleared: string[];
      changed: string[];
      heldBytes: number;
    }
  | {
      type: "batch-abort";
      cleanerId: string;
      /** EPERM/EACCES captured from the cleaner, or a cleared path outside approvedPaths */
      reason: "permission" | "extra-path";
      path?: string;
    }
  | {
      type: "run-end";
      planId: string;
      executed: string[];
      changed: string[];
      notReached: string[];
      /** why the pass stopped early; absent when it finished */
      aborted?: string;
      statfsBefore: number | null;
      statfsAfter: number | null;
    }
  | { type: "run-incomplete"; planId: string }
  | { type: "torn-tail"; droppedBytes: number; droppedSha256: string };

export type AuditType = AuditBody["type"];

export interface AuditHeader {
  seq: number;
  ts: string;
  /** hash of the previous entry; 64 zeros for the first */
  prev: string;
  /** sha256 of the canonical JSON of the entry without "hash" */
  hash: string;
}

export type AuditEntry = AuditHeader & AuditBody;

export const GENESIS_HASH = "0".repeat(64);
