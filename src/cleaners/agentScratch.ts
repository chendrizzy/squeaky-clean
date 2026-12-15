import { BaseCleaner } from "./BaseCleaner";
import {
  CacheCategory,
  CacheInfo,
  CacheSelectionCriteria,
  CacheType,
  ClearResult,
  ApprovedPaths,
} from "../types";
import { readdir, lstat, realpath, rm, stat, rename, mkdir } from "fs/promises";
import * as os from "os";
import * as path from "path";
import { printVerbose } from "../utils/cli";
import { config } from "../config";
import { resolveVolume } from "../utils/volumes";
import { analyzeTree, isWithinRoots, TmpFs, WalkBudget } from "./tmp";

/**
 * agent-scratch: folders AI agents leave behind under roots the owner lists.
 * Its own small cleaner (not more code in tmp.ts) because its action differs:
 * a scratch folder is MOVED to <volume>/.squeaky-trash/<date> and reported as
 * held, and a second, separate approval purges the trash after trashDays.
 * The safety guards (containment, every-node ownership, mtime/ctime liveness,
 * TOCTOU re-stat) are tmp.ts's own analyzeTree / isWithinRoots.
 */

export interface ScratchFs extends TmpFs {
  stat(p: string): Promise<{ dev: number }>;
  rename(from: string, to: string): Promise<void>;
  mkdir(p: string, opts: { recursive: true }): Promise<unknown>;
}

const realFs: ScratchFs = {
  readdir: (p) => readdir(p),
  lstat: (p) => lstat(p),
  realpath: (p) => realpath(p),
  rm: (p, o) => rm(p, o),
  stat: (p) => stat(p),
  rename: (a, b) => rename(a, b),
  mkdir: (p, o) => mkdir(p, o),
};

export interface AgentScratchSettings {
  roots: string[];
  activeNames: string[];
  trashDays: number;
}

export interface AgentScratchDeps {
  fs?: ScratchFs;
  now?: () => number;
  home?: () => string;
  settings?: () => AgentScratchSettings;
  /** Device id of a path; tests inject it to model volumes. */
  devOf?: (p: string) => Promise<number>;
  /** Mount root of a path; default walks up until st_dev changes. */
  mountRootOf?: (p: string) => Promise<string>;
}

const DAY_MS = 86_400_000;
export const SCRATCH_IDLE_DAYS = 14;
export const TRASH_DIR = ".squeaky-trash";
const CLAUDE_SESSION_DIRS = [
  "shell-snapshots",
  "debug",
  "session-env",
  "paste-cache",
];
const QUARANTINE_PREFIX = ".cache-quarantine-";
/** Shown by clean for held bytes: they sit in the trash, not in UB backups. */
export const HELD_NOTE = `held in ${TRASH_DIR} (space is freed when the trash is purged, after a second approval)`;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Per-candidate walk bounds; hitting one skips the candidate (fail closed).
const MAX_NODES = 200_000;
const PER_CANDIDATE_MS = 3_000;
const GLOBAL_MS = 15_000;
const DISCOVERY_TTL_MS = 60_000;

/** Clamp to the owner's 1-2 day window; anything else falls back to 2. */
export function clampTrashDays(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 2;
  return Math.min(2, Math.max(1, Math.round(v)));
}

/** darwin/win32 filesystems are case-insensitive: "MyAgent" and "myagent" are one folder. */
const foldName = (n: string): string =>
  process.platform === "darwin" || process.platform === "win32"
    ? n.toLowerCase()
    : n;

function strings(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "")
    : [];
}

function readSettings(): AgentScratchSettings {
  try {
    const s = config.get().toolSettings?.["agent-scratch"];
    const home = os.homedir();
    return {
      roots: strings(s?.roots).map((r) =>
        path.resolve(r.startsWith("~") ? path.join(home, r.slice(1)) : r),
      ),
      activeNames: strings(s?.activeNames),
      trashDays: clampTrashDays(s?.trashDays),
    };
  } catch {
    return { roots: [], activeNames: [], trashDays: 2 };
  }
}

function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

type Action = "move" | "delete" | "purge";
interface Planned {
  action: Action;
  /** Containment root the real path must sit strictly inside. */
  root: string;
  size: number;
}

export class AgentScratchCleaner extends BaseCleaner {
  name = "agent-scratch";
  type: CacheType = "system";
  description =
    "Idle agent scratch folders under configured roots (moved to a same-volume trash, purged later)";

  private readonly fs: ScratchFs;
  private readonly now: () => number;
  private readonly home: () => string;
  private readonly settings: () => AgentScratchSettings;
  private readonly devOf: (p: string) => Promise<number>;
  private readonly mountRootOf: (p: string) => Promise<string>;
  private plan = new Map<string, Planned>();
  private cached: { at: number; cats: CacheCategory[] } | null = null;
  private held = 0;
  private notCleared = 0;
  /** Bytes actually deleted or purged, by volume (moves and skips are not freed). */
  private freedByVolume: Record<string, number> = {};

  constructor(deps: AgentScratchDeps = {}) {
    super();
    this.fs = deps.fs ?? realFs;
    this.now = deps.now ?? Date.now;
    this.home = deps.home ?? os.homedir;
    this.settings = deps.settings ?? readSettings;
    this.devOf = deps.devOf ?? (async (p) => (await this.fs.stat(p)).dev);
    this.mountRootOf = deps.mountRootOf ?? ((p) => this.walkToMountRoot(p));
  }

  async isAvailable(): Promise<boolean> {
    return this.settings().roots.length > 0;
  }

  async getCacheInfo(): Promise<CacheInfo> {
    const categories = await this.getCacheCategories();
    return {
      name: this.name,
      type: this.type,
      description: this.description,
      paths: categories.flatMap((c) => c.paths),
      isInstalled: await this.isAvailable(),
      size: categories.reduce((s, c) => s + (c.size || 0), 0),
      categories,
    };
  }

  async getCacheCategories(): Promise<CacheCategory[]> {
    if (this.cached && this.now() - this.cached.at < DISCOVERY_TTL_MS) {
      return this.cached.cats;
    }
    const cats = await this.discover();
    this.cached = { at: this.now(), cats };
    return cats;
  }

  private async walkToMountRoot(p: string): Promise<string> {
    let cur = p;
    const dev = await this.devOf(cur);
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur || (await this.devOf(parent)) !== dev) return cur;
      cur = parent;
    }
  }

  /**
   * Where a path's trash lives: the home folder when the path is in it on the
   * same device (the volume root of the internal disk is not writable), else
   * the path's mount root. null when the base would be the boot volume root
   * or an unmounted /Volumes folder (same st_dev as "/").
   */
  private async trashBase(real: string): Promise<string | null> {
    const home = this.home();
    if (
      real.startsWith(home + path.sep) &&
      (await this.devOf(real)) === (await this.devOf(home))
    ) {
      return home;
    }
    const base = await this.mountRootOf(real);
    const fsRoot = path.parse(base).root;
    if (base === fsRoot) return null;
    if ((await this.devOf(base)) === (await this.devOf(fsRoot))) return null;
    return base;
  }

  private budget(globalDeadline: number): WalkBudget {
    return {
      deadline: Math.min(Date.now() + PER_CANDIDATE_MS, globalDeadline),
      nodesLeft: MAX_NODES,
    };
  }

  /** Eligible idle tree -> its size; anything recent, foreign or unverifiable -> null. */
  private async idleSize(
    p: string,
    idleDays: number,
    deadline: number,
  ): Promise<{ size: number; newest: number } | null> {
    try {
      const st = await this.fs.lstat(p);
      if (st.isSymbolicLink()) return null;
      const now = this.now();
      const r = await analyzeTree(p, st, now, this.budget(deadline), this.fs, {
        allowNestedSymlinks: true,
      });
      if (!r.eligible || now - r.newestActivityMs < idleDays * DAY_MS) {
        return null;
      }
      return { size: r.size, newest: r.newestActivityMs };
    } catch {
      return null;
    }
  }

  private async children(dir: string): Promise<string[]> {
    try {
      return (await this.fs.readdir(dir)).map((n) => path.join(dir, n));
    } catch {
      return [];
    }
  }

  private async realDir(p: string): Promise<string | null> {
    try {
      const real = await this.fs.realpath(p);
      return (await this.fs.lstat(real)).isDirectory() ? real : null;
    } catch {
      return null;
    }
  }

  private async discover(): Promise<CacheCategory[]> {
    const { roots, activeNames, trashDays } = this.settings();
    this.plan = new Map();
    if (roots.length === 0) return [];
    const now = this.now();
    const deadline = Date.now() + GLOBAL_MS;
    const cats: CacheCategory[] = [];
    const active = new Set(activeNames.map(foldName));

    const addMove = async (p: string, root: string, label: string) => {
      const name = path.basename(p);
      if (active.has(foldName(name)) || name === TRASH_DIR) return;
      const r = await this.idleSize(p, SCRATCH_IDLE_DAYS, deadline);
      if (!r || r.size <= 0) return;
      this.plan.set(p, { action: "move", root, size: r.size });
      cats.push({
        id: `agent-scratch:${p}`,
        name,
        description: `${label}: ${p} (moved to ${TRASH_DIR}, purged later)`,
        paths: [p],
        size: r.size,
        lastModified: new Date(r.newest),
        ageInDays: Math.floor((now - r.newest) / DAY_MS),
        priority: "normal",
        safety: "manual",
        held: true,
        matched: true,
        useCase: "experimental",
      });
    };

    // 1) Each immediate child of a configured root is one manual category.
    const realRoots: string[] = [];
    for (const raw of roots) {
      const root = await this.realDir(raw);
      if (!root) continue;
      realRoots.push(root);
      for (const child of await this.children(root)) {
        await addMove(child, root, "Agent scratch");
      }
    }

    // 2) ~/.claude/plugins/.cache-quarantine-* folders: manual, moved too.
    const home = this.home();
    const plugins = await this.realDir(path.join(home, ".claude", "plugins"));
    if (plugins) {
      for (const child of await this.children(plugins)) {
        if (path.basename(child).startsWith(QUARANTINE_PREFIX)) {
          await addMove(child, plugins, "Plugin cache quarantine");
        }
      }
    }

    // 3) Per-session leftovers under ~/.claude older than 14 days: deleted.
    for (const sub of CLAUDE_SESSION_DIRS) {
      const dir = await this.realDir(path.join(home, ".claude", sub));
      if (!dir) continue;
      const paths: string[] = [];
      let size = 0;
      for (const child of await this.children(dir)) {
        const r = await this.idleSize(child, SCRATCH_IDLE_DAYS, deadline);
        if (!r || r.size <= 0) continue;
        this.plan.set(child, { action: "delete", root: dir, size: r.size });
        paths.push(child);
        size += r.size;
      }
      if (paths.length === 0) continue;
      cats.push({
        id: `agent-scratch:claude-${sub}`,
        name: `Claude ${sub} (older than ${SCRATCH_IDLE_DAYS} days)`,
        description: `Old per-session files in ~/.claude/${sub}`,
        paths,
        size,
        priority: "low",
        safety: "probably-safe",
        matched: true,
        useCase: "development",
      });
    }

    // 4) Purge: .squeaky-trash/<date> folders older than trashDays.
    const bases = new Set<string>([home]);
    for (const root of realRoots) {
      const b = await this.trashBase(root).catch(() => null);
      if (b) bases.add(b);
    }
    const purge: string[] = [];
    let purgeSize = 0;
    for (const base of bases) {
      const trash = await this.realDir(path.join(base, TRASH_DIR));
      if (!trash) continue;
      for (const child of await this.children(trash)) {
        const m = DATE_RE.exec(path.basename(child));
        if (!m) continue;
        const day = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
        if (now - day < trashDays * DAY_MS) continue;
        // Moved folders were verified before the move; only size and the
        // ownership / special-file checks matter now (idle floor 0 days).
        const r = await this.idleSize(child, 0, deadline);
        if (!r) continue;
        this.plan.set(child, { action: "purge", root: trash, size: r.size });
        purge.push(child);
        purgeSize += r.size;
      }
    }
    if (purge.length > 0) {
      cats.push({
        id: "agent-scratch:squeaky-trash",
        name: "squeaky-trash",
        description: `Moved scratch folders older than ${trashDays} day(s); deleting frees the space`,
        paths: purge,
        size: purgeSize,
        priority: "normal",
        safety: "manual",
        matched: true,
        useCase: "archived",
      });
    }
    return cats;
  }

  // Moves are held (still on disk) and failed clears free nothing, so both
  // stay in sizeAfter; v0.6.7 held semantics (freed = sizeBefore - sizeAfter).
  private account(r: ClearResult, dryRun?: boolean): ClearResult {
    if (dryRun) {
      let held = 0;
      for (const p of r.clearedPaths) {
        const planned = this.plan.get(p);
        if (planned?.action === "move") held += planned.size;
      }
      return {
        ...r,
        sizeAfter: held,
        heldBytes: held,
        ...(held > 0 && { heldNote: HELD_NOTE }),
      };
    }
    return {
      ...r,
      sizeAfter: this.held + this.notCleared,
      heldBytes: this.held,
      ...(this.held > 0 && { heldNote: HELD_NOTE }),
      volumeBreakdown: this.freedByVolume,
    };
  }

  async clear(
    dryRun?: boolean,
    criteria?: CacheSelectionCriteria,
    cacheInfo?: CacheInfo,
    protectedPaths?: string[],
  ): Promise<ClearResult> {
    this.held = this.notCleared = 0;
    this.freedByVolume = {};
    const r = await super.clear(dryRun, criteria, cacheInfo, protectedPaths);
    return this.account(r, dryRun);
  }

  async clearByCategory(
    categoryIds: string[],
    dryRun?: boolean,
    cacheInfo?: CacheInfo,
    protectedPaths?: string[],
    allowManualIds?: string[],
    approvedPaths?: ApprovedPaths,
  ): Promise<ClearResult> {
    this.held = this.notCleared = 0;
    this.freedByVolume = {};
    const r = await super.clearByCategory(
      categoryIds,
      dryRun,
      cacheInfo,
      protectedPaths,
      allowManualIds,
      approvedPaths,
    );
    return this.account(r, dryRun);
  }

  /** Re-verify, then move / delete / purge one path. Any doubt skips it. */
  protected async clearPath(p: string): Promise<void> {
    const planned = this.plan.get(p);
    if (!planned) {
      printVerbose(`agent-scratch: ${p} was not in the scan; skipping`);
      return;
    }
    const skip = (why: string) => {
      this.notCleared += planned.size;
      printVerbose(`agent-scratch: skipping ${p}: ${why}`);
    };
    try {
      const st = await this.fs.lstat(p);
      if (st.isSymbolicLink()) return skip("symlink");
      const real = await this.fs.realpath(p);
      if (!isWithinRoots(real, [planned.root])) return skip("outside root");
      // TOCTOU: re-stat and re-walk the canonical path right before acting.
      const fresh = await this.fs.lstat(real);
      if (fresh.isSymbolicLink()) return skip("symlink (race)");
      const idleDays = planned.action === "purge" ? 0 : SCRATCH_IDLE_DAYS;
      const r = await analyzeTree(
        real,
        fresh,
        this.now(),
        this.budget(Date.now() + PER_CANDIDATE_MS),
        this.fs,
        { allowNestedSymlinks: true },
      );
      if (!r.eligible) return skip(r.reason ?? "not eligible");
      if (this.now() - r.newestActivityMs < idleDays * DAY_MS) {
        return skip("recently active");
      }
      if (planned.action !== "move") {
        // Resolve the volume first: the path is gone after the rm.
        const volume = await resolveVolume(real);
        await this.fs.rm(real, { recursive: true, force: true });
        this.freedByVolume[volume] =
          (this.freedByVolume[volume] || 0) + planned.size;
        return;
      }
      if (
        this.settings()
          .activeNames.map(foldName)
          .includes(foldName(path.basename(real)))
      ) {
        return skip("active name");
      }
      const base = await this.trashBase(real);
      if (!base) return skip("no writable trash on this volume");
      const srcDev = await this.devOf(real);
      if ((await this.devOf(base)) !== srcDev) return skip("different device");
      const day = path.join(base, TRASH_DIR, localDate(this.now()));
      await this.fs.mkdir(day, { recursive: true });
      if ((await this.devOf(day)) !== srcDev) return skip("different device");
      let dest = path.join(day, path.basename(real));
      for (let i = 1; await this.exists(dest); i++) {
        dest = path.join(day, `${path.basename(real)}-${i}`);
      }
      await this.fs.rename(real, dest); // never copies: EXDEV throws -> skip
      this.held += planned.size;
    } catch (err) {
      skip(err instanceof Error ? err.message : String(err));
    }
  }

  private async exists(p: string): Promise<boolean> {
    return this.fs.lstat(p).then(
      () => true,
      () => false,
    );
  }
}

export default new AgentScratchCleaner();
