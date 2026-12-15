import { BaseCleaner } from "./BaseCleaner";
import {
  CacheCategory,
  CacheInfo,
  CacheSelectionCriteria,
  CacheType,
  ClearResult,
  SafetyTier,
} from "../types";
import { readdir, lstat, realpath } from "fs/promises";
import * as os from "os";
import * as path from "path";
import { printVerbose } from "../utils/cli";
import { computeVolumeBreakdown } from "../utils/volumes";
import { config } from "../config";
import { run as execRun } from "../ub/exec";

/**
 * project-artifacts: the single owner of regenerable build output inside the
 * project roots the owner configured (toolSettings["project-artifacts"].roots).
 * Scanning never spawns; git/lsof run only at clear time, per delete, with
 * timeouts, and any check that cannot run skips the delete (fail closed).
 */

export const MAX_DEPTH = 5; // artifact folder depth below a root
export const NODE_BUDGET = 50_000; // directory entries read per scan
export const INNER_BUDGET = 20_000; // entries read inside one artifact for its idle clock
const SRC_BUDGET = 200; // top-level entries of a project dir read for its idle clock
const SCAN_TTL_MS = 60_000;
const GIT_TIMEOUT = 15_000;
const LSOF_TIMEOUT = 30_000;
const DAY = 24 * 60 * 60 * 1000;

const LOCKFILES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
];

/** Artifact folder name -> "does this project dir own one?" */
const RULES: Record<string, (files: Set<string>) => boolean> = {
  target: (f) => f.has("Cargo.toml"),
  node_modules: (f) => LOCKFILES.some((l) => f.has(l)),
  ".venv": (f) =>
    ["pyproject.toml", "setup.py", "Pipfile", "uv.lock"].some((m) =>
      f.has(m),
    ) || [...f].some((n) => /^requirements.*\.txt$/.test(n)),
  ".next": (f) => f.has("package.json"),
  ".turbo": (f) => f.has("package.json") || f.has("turbo.json"),
};

/** Never walked into: artifact names (matched or not) and git internals. */
const NO_DESCEND = new Set([...Object.keys(RULES), ".git"]);

export const BUILD_TOOLS = [
  "cargo",
  "rustc",
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "vite",
  "next",
  "python",
  "xcodebuild",
  "gradle",
];

type RunFn = typeof execRun;

export interface ProjectArtifactsOptions {
  roots?: string[];
  exclude?: string[];
  run?: RunFn;
  now?: () => number;
  nodeBudget?: number;
  innerBudget?: number;
}

interface ScanMeta {
  dev: number;
  projectDir: string;
}

interface Holder {
  cmd: string;
  names: string[];
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/")
    ? path.join(os.homedir(), p.slice(1))
    : p;
}

function readSetting(key: "roots" | "exclude"): string[] {
  try {
    const v = config.get().toolSettings?.["project-artifacts"]?.[key];
    return Array.isArray(v)
      ? v
          .filter((s): s is string => typeof s === "string" && s.trim() !== "")
          .map((s) => path.resolve(expandHome(s.trim())))
      : [];
  } catch {
    return [];
  }
}

export function projectArtifactRoots(): string[] {
  return readSetting("roots");
}

function isUnder(p: string, prefix: string): boolean {
  const rel = path.relative(prefix, p);
  return (
    rel === "" || (rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel))
  );
}

/** Other cleaners (cargo cwd target, turbo local .turbo) defer to project-artifacts here. */
export function isUnderProjectArtifactRoots(
  p: string,
  roots: string[] = projectArtifactRoots(),
): boolean {
  const abs = path.resolve(p);
  return roots.some((r) => isUnder(abs, r));
}

export function categoryIdFor(p: string): string {
  return `project-artifacts:${p.replace(/[^a-zA-Z0-9._/\\-]+/g, "-")}`;
}

export function tierFor(
  artifactPath: string,
  idleDays: number,
  clockComplete: boolean,
): SafetyTier {
  if (path.basename(artifactPath) === ".venv") return "caution";
  const segs = artifactPath.split(/[\\/]+/);
  if (segs.some((s, i) => s === ".claude" && segs[i + 1] === "worktrees"))
    return "caution";
  if (!clockComplete) return "caution";
  if (idleDays >= 90) return "safe";
  if (idleDays >= 30) return "probably-safe";
  return "caution";
}

export class ProjectArtifactsCleaner extends BaseCleaner {
  name = "project-artifacts";
  type: CacheType = "build-tool";
  description =
    "Project build artifacts (target, node_modules, .venv, .next, .turbo) under configured roots";

  /** True when the last scan hit its node budget; unwalked parts offer nothing. */
  lastScanPartial = false;

  private scanned = new Map<string, ScanMeta>();
  private scanCache?: { at: number; cats: CacheCategory[] };
  private holders: Holder[] | null | undefined; // undefined: no batch open
  private skipped = new Set<string>();

  constructor(private opts: ProjectArtifactsOptions = {}) {
    super();
  }

  private roots(): string[] {
    return (
      this.opts.roots?.map((r) => path.resolve(r)) ?? projectArtifactRoots()
    );
  }

  private excludes(): string[] {
    return (
      this.opts.exclude?.map((r) => path.resolve(r)) ?? readSetting("exclude")
    );
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private run(...a: Parameters<RunFn>): ReturnType<RunFn> {
    return (this.opts.run ?? execRun)(...a);
  }

  async isAvailable(): Promise<boolean> {
    for (const r of this.roots()) {
      try {
        const st = await lstat(r);
        if (st.isDirectory()) return true;
      } catch {
        /* missing root */
      }
    }
    return false;
  }

  async getCacheInfo(): Promise<CacheInfo> {
    const cats = await this.getCacheCategories();
    return {
      name: this.name,
      type: this.type,
      description: this.description,
      paths: cats.flatMap((c) => c.paths),
      isInstalled: cats.length > 0,
      size: cats.reduce((s, c) => s + (c.size ?? 0), 0),
    };
  }

  async getCacheCategories(): Promise<CacheCategory[]> {
    if (this.scanCache && this.now() - this.scanCache.at < SCAN_TTL_MS) {
      return this.scanCache.cats;
    }
    const found = await this.findArtifacts();
    const cats: CacheCategory[] = [];
    for (const f of found)
      cats.push(await this.toCategory(f.artifact, f.projectDir));
    this.scanCache = { at: this.now(), cats };
    return cats;
  }

  /** Bounded walk of every root; never follows symlinks, never enters .git or an artifact. */
  private async findArtifacts(): Promise<
    { artifact: string; projectDir: string }[]
  > {
    this.scanned.clear();
    this.lastScanPartial = false;
    const excludes = this.excludes();
    const out: { artifact: string; projectDir: string }[] = [];
    let nodes = 0;

    for (const root of this.roots()) {
      try {
        const st = await lstat(root);
        if (!st.isDirectory()) continue; // a symlinked root is not crossed either
      } catch {
        continue;
      }
      const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
      while (queue.length) {
        const { dir, depth } = queue.shift()!;
        if (excludes.some((e) => isUnder(dir, e))) continue;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        // Fail closed: a listing that would overrun the budget is not used, so
        // everything offered comes from fully-read directories.
        if (nodes + entries.length > (this.opts.nodeBudget ?? NODE_BUDGET)) {
          this.lastScanPartial = true;
          printVerbose(
            `project-artifacts: node budget hit; ${queue.length + 1} folder(s) under ${root} not scanned`,
          );
          return out;
        }
        nodes += entries.length;

        const files = new Set(
          entries.filter((e) => e.isFile()).map((e) => String(e.name)),
        );
        for (const e of entries) {
          const name = String(e.name);
          if (!e.isDirectory()) continue; // symlinks are never directories here
          const child = path.join(dir, name);
          if (excludes.some((x) => isUnder(child, x))) continue;
          const rule = RULES[name];
          if (rule) {
            if (depth + 1 <= MAX_DEPTH && rule(files)) {
              out.push({ artifact: child, projectDir: dir });
            }
            continue;
          }
          if (NO_DESCEND.has(name)) continue;
          if (depth + 1 < MAX_DEPTH)
            queue.push({ dir: child, depth: depth + 1 });
        }
      }
    }
    return out;
  }

  private async toCategory(
    artifact: string,
    projectDir: string,
  ): Promise<CacheCategory> {
    const st = await lstat(artifact);
    this.scanned.set(artifact, { dev: st.dev, projectDir });

    const src = await this.newestTopLevelFile(projectDir);
    const inner = await this.newestInside(artifact, st.mtimeMs);
    const newest = Math.max(src, inner.newest);
    const idleDays = Math.floor((this.now() - newest) / DAY);
    const safety = tierFor(artifact, idleDays, inner.complete);

    return {
      id: categoryIdFor(artifact),
      name: `${path.basename(projectDir)}/${path.basename(artifact)}`,
      description: inner.complete
        ? `${artifact} (idle ${idleDays}d)`
        : `${artifact} (idle clock unverified: too many files)`,
      paths: [artifact],
      size: await this.getDirectorySize(artifact),
      lastModified: new Date(newest),
      priority: safety === "safe" ? "low" : "normal",
      safety,
      matched: true,
      useCase: "development",
      isProjectSpecific: true,
      projectPath: projectDir,
      ageInDays: idleDays,
    };
  }

  /** Newest mtime among the project dir's top-level files (manifest, lockfile, sources). */
  private async newestTopLevelFile(projectDir: string): Promise<number> {
    let newest = 0;
    try {
      const entries = await readdir(projectDir, { withFileTypes: true });
      for (const e of entries.slice(0, SRC_BUDGET)) {
        if (!e.isFile()) continue;
        try {
          newest = Math.max(
            newest,
            (await lstat(path.join(projectDir, String(e.name)))).mtimeMs,
          );
        } catch {
          /* vanished */
        }
      }
    } catch {
      /* unreadable: the artifact clock still applies */
    }
    return newest;
  }

  /** Newest mtime inside the artifact, breadth-first, never through symlinks. */
  private async newestInside(
    dir: string,
    selfMtime: number,
  ): Promise<{ newest: number; complete: boolean }> {
    let newest = selfMtime;
    let nodes = 0;
    const queue = [dir];
    while (queue.length) {
      const d = queue.shift()!;
      let entries;
      try {
        entries = await readdir(d, { withFileTypes: true });
      } catch {
        return { newest, complete: false };
      }
      nodes += entries.length;
      if (nodes > (this.opts.innerBudget ?? INNER_BUDGET))
        return { newest, complete: false };
      for (const e of entries) {
        const p = path.join(d, String(e.name));
        try {
          const st = await lstat(p);
          newest = Math.max(newest, st.mtimeMs);
          if (st.isDirectory()) queue.push(p);
        } catch {
          return { newest, complete: false };
        }
      }
    }
    return { newest, complete: true };
  }

  async clear(
    dryRun?: boolean,
    criteria?: CacheSelectionCriteria,
    cacheInfo?: CacheInfo,
    protectedPaths?: string[],
  ): Promise<ClearResult> {
    return this.batch(dryRun, () =>
      super.clear(dryRun, criteria, cacheInfo, protectedPaths),
    );
  }

  async clearByCategory(
    categoryIds: string[],
    dryRun?: boolean,
    cacheInfo?: CacheInfo,
    protectedPaths?: string[],
    allowManualIds?: string[],
  ): Promise<ClearResult> {
    return this.batch(dryRun, () =>
      super.clearByCategory(
        categoryIds,
        dryRun,
        cacheInfo,
        protectedPaths,
        allowManualIds,
      ),
    );
  }

  /** One lsof per batch; skipped paths are taken back out of the result. */
  private async batch(
    dryRun: boolean | undefined,
    fn: () => Promise<ClearResult>,
  ): Promise<ClearResult> {
    if (dryRun) return fn();
    this.skipped.clear();
    this.holders = await this.buildToolHolders();
    try {
      const r = await fn();
      if (this.skipped.size === 0) return r;
      const cats = await this.getCacheCategories();
      const kept = cats.filter(
        (c) =>
          r.clearedCategories?.includes(c.id) &&
          !c.paths.some((p) => this.skipped.has(p)),
      );
      return {
        ...r,
        sizeBefore: kept.reduce((s, c) => s + (c.size ?? 0), 0),
        clearedPaths: r.clearedPaths.filter((p) => !this.skipped.has(p)),
        clearedCategories: kept.map((c) => c.id),
        categoryBreakdown: r.categoryBreakdown?.filter((b) =>
          kept.some((c) => c.id === b.id),
        ),
        volumeBreakdown: await computeVolumeBreakdown(
          kept.map((c) => ({ paths: c.paths, size: c.size ?? 0 })),
        ),
      };
    } finally {
      this.holders = undefined;
    }
  }

  /** Build-tool processes and every path they hold (cwd included); null when lsof cannot answer. */
  private async buildToolHolders(): Promise<Holder[] | null> {
    if (process.platform === "win32") return null; // no lsof: list, never delete
    const args = ["+c", "0", "-n", "-P", "-w", "-F", "pcn"];
    for (const t of BUILD_TOOLS) args.push("-c", t);
    try {
      const r = await this.run("lsof", args, LSOF_TIMEOUT);
      // lsof exits 1 whenever any -c name matched nothing (normal here); -w mutes
      // warnings, so any stderr text or a higher code is a real failure.
      if (r.code > 1 || r.stderr.trim()) return null;
      const out: Holder[] = [];
      const self: Holder = { cmd: "", names: [] }; // our own node process is not a build
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("p"))
          out.push(
            Number(line.slice(1)) === process.pid
              ? self
              : { cmd: "", names: [] },
          );
        else if (line.startsWith("c") && out.length)
          out[out.length - 1].cmd = line.slice(1);
        else if (line.startsWith("n") && out.length)
          out[out.length - 1].names.push(line.slice(1));
      }
      return out.filter((h) => h !== self);
    } catch (e) {
      printVerbose(
        `project-artifacts: lsof failed (${(e as Error).message}); skipping deletes`,
      );
      return null;
    }
  }

  private skip(p: string, why: string): void {
    this.skipped.add(p);
    printVerbose(`project-artifacts: skipping ${p}: ${why}`);
  }

  /** Re-checks right before each delete; any failure skips this path. */
  protected async clearPath(p: string): Promise<void> {
    try {
      const meta = this.scanned.get(p);
      if (!meta) return this.skip(p, "not from this scan");
      if (this.holders === undefined) return this.skip(p, "no checked batch");
      if (this.holders === null)
        return this.skip(p, "process check unavailable");

      const st = await lstat(p);
      if (st.isSymbolicLink() || !st.isDirectory())
        return this.skip(p, "no longer a real directory");
      if (st.dev !== meta.dev) return this.skip(p, "device changed since scan");

      let scope = meta.projectDir;
      const rev = await this.run(
        "git",
        [
          "-C",
          meta.projectDir,
          "rev-parse",
          "--show-toplevel",
          "--absolute-git-dir",
        ],
        GIT_TIMEOUT,
      );
      if (rev.code === 0) {
        const [top, gitDir] = rev.stdout.trim().split("\n");
        if (!top || !gitDir) return this.skip(p, "git rev-parse gave no repo");
        scope = top;
        const ls = await this.run(
          "git",
          // relative to the project dir, so a symlinked parent (/var -> /private/var) cannot misplace it
          ["-C", meta.projectDir, "ls-files", "--", path.basename(p)],
          GIT_TIMEOUT,
        );
        if (ls.code !== 0) return this.skip(p, "git ls-files failed");
        if (ls.stdout.trim()) return this.skip(p, "tracked by git");
        try {
          await lstat(path.join(gitDir, "index.lock"));
          return this.skip(p, "git index.lock present");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT")
            return this.skip(p, "cannot check index.lock");
        }
      } else if (!/not a git repository/i.test(rev.stderr)) {
        return this.skip(p, "git check failed");
      }

      const scopes = new Set([scope]);
      try {
        scopes.add(await realpath(scope));
      } catch {
        /* keep the plain path */
      }
      const busy = this.holders.find((h) =>
        h.names.some((n) => [...scopes].some((s) => isUnder(n, s))),
      );
      if (busy) return this.skip(p, `in use by ${busy.cmd || "a build tool"}`);

      await super.clearPath(p);
    } catch (e) {
      this.skip(p, `check failed: ${(e as Error).message}`);
    }
  }
}

export default new ProjectArtifactsCleaner();
