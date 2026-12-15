import { BaseCleaner } from "./BaseCleaner";
import { CacheCategory, CacheInfo, CacheType } from "../types";
import { promises as fsp } from "fs";
import * as os from "os";
import * as path from "path";
import { minimatch } from "minimatch";
import { printVerbose } from "../utils/cli";
import { getCachedDirectorySize, pathExists } from "../utils/fs";
import { classifyCachePath, getDiscoveryRoots } from "../safety/rules";
import { config } from "../config";

interface Candidate {
  /** Absolute directory path of the cache candidate. */
  dir: string;
  /** Stable relative identifier, e.g. "library-caches/com.spotify.client". */
  relId: string;
  /** Human-readable name. */
  name: string;
  /** Explicit file paths to offer instead of the whole dir (aged log files). */
  files?: Array<{ path: string; size: number; mtime: Date }>;
}

/** DiagnosticReports files younger than this are kept (crash logs in use). */
const DIAGNOSTIC_REPORT_MIN_AGE_DAYS = 14;

/** Fixed per-app cache child names checked one level under app dirs. */
const APP_CHILD_KINDS_DARWIN = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  path.join("Service Worker", "CacheStorage"),
  "GrShaderCache",
  "ShaderCache",
  "CachedData",
];
const APP_CHILD_KINDS_WIN32 = ["Cache", "Code Cache", "GPUCache"];
const APP_CHILD_KINDS_LINUX = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "GrShaderCache",
];

/** Upper bound on candidates sized/reported in a single discovery pass. */
// Real systems show ~470 candidates (this dev machine); 800 covers heavy
// setups while still bounding pathological directory layouts.
const MAX_CANDIDATES = 800;

/**
 * Hard ceiling on candidates SIZED in one pass. Above MAX_CANDIDATES we still
 * size everything up to this many and then keep the largest MAX_CANDIDATES by
 * size, so the biggest caches are never dropped merely for appearing late in
 * readdir order. Above this ceiling we fall back to directory-order slicing.
 */
const HARD_MAX_CANDIDATES = 4000;

/** Discovery results are reused for this long within one scan. */
const DISCOVERY_TTL_MS = 2 * 60 * 1000;

function slugSegment(segment: string): string {
  return segment
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** "library-caches/com.spotify.client" -> "app-caches:library-caches/com.spotify.client" */
function makeId(relId: string): string {
  return `app-caches:${relId.split("/").map(slugSegment).join("/")}`;
}

/**
 * Normalized, OS-neutral app identity from a relId. The app segment is the
 * second path part for per-app layouts (library-caches/<app>,
 * xdg-config/<app>/<kind>, containers/<bundle>, flatpak/<id>/cache, ...) and
 * the whole relId for single-segment roots (e.g. "local-temp"). Slugged so it
 * is stable and case-insensitive across platforms - the same Spotify cache is
 * "com.spotify.client" whether discovered under macOS containers or Linux
 * flatpak, so one exclude pattern works everywhere.
 */
export function appKeyForRelId(relId: string): string {
  const parts = relId.split("/");
  return slugSegment(parts.length > 1 ? parts[1] : parts[0]);
}

/** lstat-based: Chromium's SingletonLock is a (often dangling) symlink. */
async function pathExistsNoFollow(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

const NAME_SPLIT = /[.\-_\s]+/;

/** True when `needle` tokens appear as a contiguous run inside `hay` tokens. */
function hasTokenRun(hay: string[], needle: string[]): boolean {
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (needle.every((t, j) => hay[i + j] === t)) return true;
  }
  return false;
}

/**
 * Match an app against a user exclude pattern. Plain patterns are a
 * case-insensitive match on WHOLE TOKENS of the (slugged) appKey or display
 * name (split on . - _ space): "spotify" still excludes com.spotify.client
 * (as it did when this was a substring match, so saved configs keep
 * protecting their apps) and "dia" excludes Dia, but "dia" never matches
 * "media-tool" or "Arcadia". Patterns containing * or ? are globbed via
 * minimatch for deliberate wildcards ("com.apple.*").
 */
export function matchesExclude(
  appKey: string,
  patterns: string[],
  displayName?: string,
): boolean {
  const names = [appKey];
  if (displayName) names.push(displayName.trim().toLowerCase());
  return patterns.some((raw) => {
    const p = raw.trim().toLowerCase();
    if (!p) return false;
    if (p.includes("*") || p.includes("?"))
      return names.some((n) => minimatch(n, p));
    const needle = p.split(NAME_SPLIT).filter(Boolean);
    return names.some(
      (n) => n === p || hasTokenRun(n.split(NAME_SPLIT), needle),
    );
  });
}

/** Raw (unslugged) app segment of a relId, used as the display name. */
function appNameForRelId(relId: string): string {
  const parts = relId.split("/");
  return parts.length > 1 ? parts[1] : parts[0];
}

/** User-configured appKey exclude patterns (empty when unset). */
function readAppCacheExcludes(): string[] {
  try {
    const exclude = config.get().toolSettings?.["app-caches"]?.exclude;
    return Array.isArray(exclude)
      ? exclude.filter((s): s is string => typeof s === "string")
      : [];
  } catch {
    return [];
  }
}

async function listSubdirs(
  root: string,
  followLinks = false,
): Promise<string[]> {
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    // A symlinked app dir (relocated home) is a Dirent symlink, not a
    // directory: keep it when its target is a directory. Only callers that
    // then look for a fixed cache child name follow links; a wholesale
    // candidate must never be a link that could point at user data.
    const keep = await Promise.all(
      entries.map(
        async (e) =>
          e.isDirectory() ||
          (followLinks &&
            e.isSymbolicLink() &&
            (await isDirectory(path.join(root, e.name)))),
      ),
    );
    return entries.filter((_, i) => keep[i]).map((e) => e.name);
  } catch {
    return [];
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(dir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/** Cheap non-empty check: one readdir, far cheaper than sizing with du. */
async function dirHasEntries(dir: string): Promise<boolean> {
  try {
    const entries = await fsp.readdir(dir);
    return entries.length > 0;
  } catch {
    return false;
  }
}

/**
 * System-wide application cache discovery. Scans well-known platform cache
 * roots, classifies every candidate through the safety rule engine
 * (safe / probably-safe / caution / manual; "never" and "claimed" paths are
 * excluded entirely), and exposes the survivors as cache categories.
 *
 * Inherits clear()/clearByCategory() from BaseCleaner so the manual-tier
 * consent gate and safety-tier filtering always apply.
 */
export class AppCacheDiscoveryCleaner extends BaseCleaner {
  name = "app-caches";
  type: CacheType = "system";
  description =
    "Discovered application caches across the whole system (with safety classification)";

  private cachedCategories: CacheCategory[] | null = null;
  private discoveredAt = 0;
  private discoveryInFlight: Promise<CacheCategory[]> | null = null;

  async isAvailable(): Promise<boolean> {
    for (const root of getDiscoveryRoots()) {
      if (await pathExists(root)) return true;
    }
    return false;
  }

  async getCacheInfo(): Promise<CacheInfo> {
    const categories = await this.discover();
    return {
      name: this.name,
      type: this.type,
      description: this.description,
      paths: categories.flatMap((c) => c.paths),
      isInstalled: true,
      size: categories.reduce((sum, c) => sum + (c.size || 0), 0),
      categories,
    };
  }

  async getCacheCategories(): Promise<CacheCategory[]> {
    return this.discover();
  }

  /**
   * Run (or reuse) discovery: collect candidates, classify, size them
   * concurrently, and build categories. Results are cached on the instance
   * so getCacheInfo() + getCacheCategories() within one scan only walk the
   * filesystem once.
   */
  private async discover(): Promise<CacheCategory[]> {
    const now = Date.now();
    if (this.cachedCategories && now - this.discoveredAt < DISCOVERY_TTL_MS) {
      return this.cachedCategories;
    }
    // Memoize the in-flight run: getCacheInfo() and getCacheCategories() are
    // often called back-to-back within one scan; without this each would kick
    // off a full filesystem discovery, because the TTL cache is only populated
    // once the first run finishes.
    if (this.discoveryInFlight) return this.discoveryInFlight;

    this.discoveryInFlight = this.runDiscovery()
      .then((categories) => {
        this.cachedCategories = categories;
        this.discoveredAt = Date.now();
        return categories;
      })
      .finally(() => {
        this.discoveryInFlight = null;
      });
    return this.discoveryInFlight;
  }

  private async runDiscovery(): Promise<CacheCategory[]> {
    // Phase timing for performance work, gated behind SQUEAKY_PROFILE=1 and
    // written to stderr so stdout/JSON stays clean. Zero cost when disabled.
    const profile = process.env.SQUEAKY_PROFILE === "1";
    let phaseStart = Date.now();
    const mark = (label: string): void => {
      if (!profile) return;
      process.stderr.write(
        `[app-caches profile] ${label}: ${((Date.now() - phaseStart) / 1000).toFixed(2)}s\n`,
      );
      phaseStart = Date.now();
    };

    const candidates = await this.collectCandidates();
    mark(`collectCandidates (${candidates.length} candidates)`);

    const excludeGlobs = readAppCacheExcludes();
    const kept: Array<
      Candidate & {
        safety: CacheCategory["safety"];
        matched: boolean;
        reason: string;
        appKey: string;
      }
    > = [];
    for (const candidate of candidates) {
      const { verdict, reason, matched } = classifyCachePath(candidate.dir);
      if (verdict === "never" || verdict === "claimed") {
        printVerbose(
          `app-caches: skipping ${candidate.dir} (${verdict}: ${reason})`,
        );
        continue;
      }
      // User exclude prefs apply HERE - before the empty-check and sizing - so
      // excluded apps cost nothing to size and never reach tier logic. This is
      // orthogonal to the manual-consent gate: excluding an app removes it
      // entirely; it never relaxes protection on anything that is kept.
      const appKey = appKeyForRelId(candidate.relId);
      if (
        excludeGlobs.length > 0 &&
        matchesExclude(appKey, excludeGlobs, appNameForRelId(candidate.relId))
      ) {
        printVerbose(
          `app-caches: excluding ${candidate.dir} (appKey "${appKey}" matches user exclude)`,
        );
        continue;
      }
      kept.push({ ...candidate, safety: verdict, matched, reason, appKey });
    }
    mark(`classify + exclude (${kept.length} kept)`);

    // Drop empty cache dirs before sizing: most discovered candidates -
    // especially sandboxed-app containers, ~99% of which are empty on a real
    // Mac - have nothing to reclaim, and a single readdir is far cheaper than
    // spawning du for each. This keeps the full-system scan fast even with
    // thousands of container candidates.
    const nonEmpty: typeof kept = [];
    for (let i = 0; i < kept.length; i += 64) {
      const chunk = kept.slice(i, i + 64);
      const present = await Promise.all(chunk.map((c) => dirHasEntries(c.dir)));
      chunk.forEach((candidate, idx) => {
        if (present[idx]) nonEmpty.push(candidate);
      });
    }
    mark(`empty-check (${nonEmpty.length} non-empty of ${kept.length})`);

    // Two aliases of one folder (symlinked app dirs) must be sized and
    // cleared once: keep the first candidate per resolved path.
    const realDirs = await Promise.all(
      nonEmpty.map((c) => fsp.realpath(c.dir).catch(() => c.dir)),
    );
    const seenReal = new Set<string>();
    const unique = nonEmpty.filter((_, i) => {
      if (seenReal.has(realDirs[i])) return false;
      seenReal.add(realDirs[i]);
      return true;
    });

    // Size everything (up to a hard ceiling) BEFORE bounding, so that when
    // there are more than MAX_CANDIDATES we keep the largest by size rather
    // than whichever came first in readdir order - the biggest caches are
    // exactly the ones worth surfacing.
    let toSize = unique;
    if (unique.length > HARD_MAX_CANDIDATES) {
      printVerbose(
        `app-caches: ${unique.length} non-empty candidates exceed the hard cap; sizing the first ${HARD_MAX_CANDIDATES} in directory order`,
      );
      toSize = unique.slice(0, HARD_MAX_CANDIDATES);
    }

    // Size all candidates concurrently; getCachedDirectorySize internally
    // caps concurrent du invocations, so this fan-out is safe. Survey
    // budget: 4s per directory so big caches (browser/Electron trees, model
    // stores) cannot stall the shared sizing queue - outliers fall back to a
    // sampled estimate, which is fine for discovery display (real freed bytes
    // are measured at clean time, not here).
    let categories = await Promise.all(
      toSize.map(async (candidate): Promise<CacheCategory> => {
        const size = candidate.files
          ? candidate.files.reduce((sum, f) => sum + f.size, 0)
          : await getCachedDirectorySize(candidate.dir, false, 4000);
        let lastModified: Date | undefined;
        let ageInDays: number | undefined;
        try {
          const stat = await fsp.stat(candidate.dir);
          lastModified = stat.mtime;
          ageInDays = Math.floor(
            (Date.now() - stat.mtime.getTime()) / (1000 * 60 * 60 * 24),
          );
        } catch {
          // stat failures only cost recency metadata
        }

        return {
          id: makeId(candidate.relId),
          name: candidate.name,
          description: `${candidate.reason} (${candidate.dir})`,
          paths: candidate.files
            ? candidate.files.map((f) => f.path)
            : [candidate.dir],
          size,
          lastModified,
          ageInDays,
          priority: "normal",
          safety: candidate.safety,
          matched: candidate.matched,
          useCase: "development",
          appKey: candidate.appKey,
        };
      }),
    );
    mark(`sizing (${categories.length} sized via du)`);

    // Keep the largest MAX_CANDIDATES once sized, so truncation never hides a
    // big cache behind hundreds of tiny ones. Order is otherwise preserved
    // (no re-sort) when we are under the cap.
    if (categories.length > MAX_CANDIDATES) {
      printVerbose(
        `app-caches: keeping the ${MAX_CANDIDATES} largest of ${categories.length} discovered caches`,
      );
      categories = categories
        .slice()
        .sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
        .slice(0, MAX_CANDIDATES);
    }

    return categories;
  }

  /** Enumerate candidate cache directories for the current platform. */
  private async collectCandidates(): Promise<Candidate[]> {
    const home = os.homedir();
    const platform = os.platform();
    const candidates: Candidate[] = [];

    const addSubdirs = async (
      root: string,
      relPrefix: string,
    ): Promise<void> => {
      for (const sub of await listSubdirs(root)) {
        candidates.push({
          dir: path.join(root, sub),
          relId: `${relPrefix}/${sub}`,
          name: sub,
        });
      }
    };

    // One level under each app dir: check only the fixed cache child names.
    const addAppChildren = async (
      root: string,
      relPrefix: string,
      kinds: string[],
      nameLabel: string,
      skipDirs: string[] = [],
    ): Promise<void> => {
      const skipLower = skipDirs.map((d) => d.toLowerCase());
      for (const app of await listSubdirs(root, true)) {
        if (skipLower.includes(app.toLowerCase())) continue;
        for (const kind of kinds) {
          const dir = path.join(root, app, kind);
          if (!(await isDirectory(dir))) continue;
          candidates.push({
            dir,
            relId: `${relPrefix}/${app}/${kind}`,
            name: `${nameLabel}: ${app}/${kind}`,
          });
        }
      }
    };

    // Chromium-family profile caches: <app>/<Default|Profile N>/<kind>, with
    // the profile dirs optionally under "User Data" (Arc, Dia) or
    // "BraveSoftware/Brave-Browser" (Brave; app dir is BraveSoftware). Google (Chrome) is skipped:
    // chrome.ts owns it.
    const addProfileChildren = async (
      root: string,
      relPrefix: string,
      kinds: string[],
    ): Promise<void> => {
      for (const app of await listSubdirs(root, true)) {
        if (["caches", "google"].includes(app.toLowerCase())) continue;
        for (const nested of [[], ["User Data"], ["Brave-Browser"]]) {
          const base = path.join(root, app, ...nested);
          // Chromium's SingletonLock marks a running (or crashed) browser:
          // skip its profiles, fail closed, since scans cannot spawn ps.
          if (await pathExistsNoFollow(path.join(base, "SingletonLock")))
            continue;
          for (const profile of await listSubdirs(base, true)) {
            if (!/^(Default|Profile \d+)$/.test(profile)) continue;
            for (const kind of kinds) {
              const dir = path.join(base, profile, kind);
              if (!(await isDirectory(dir))) continue;
              candidates.push({
                dir,
                relId: [relPrefix, app, ...nested, profile, kind].join("/"),
                name: `App Support: ${[app, ...nested, profile, kind].join("/")}`,
              });
            }
          }
        }
      }
    };

    // Old DiagnosticReports files, offered file by file (never the folder).
    const addAgedDiagnosticReports = async (dir: string): Promise<void> => {
      const cutoff =
        Date.now() - DIAGNOSTIC_REPORT_MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
      const files: NonNullable<Candidate["files"]> = [];
      try {
        for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
          if (!e.isFile()) continue;
          const file = path.join(dir, e.name);
          const st = await fsp.stat(file);
          if (st.mtime.getTime() < cutoff) {
            files.push({ path: file, size: st.size, mtime: st.mtime });
          }
        }
      } catch {
        return;
      }
      if (files.length === 0) return;
      candidates.push({
        dir,
        relId: "logs/DiagnosticReports",
        name: `DiagnosticReports older than ${DIAGNOSTIC_REPORT_MIN_AGE_DAYS} days`,
        files,
      });
    };

    // Sandboxed-app caches live inside each app's container, under a fixed
    // Caches subpath - never the app's Data root. The bundle id is a path
    // segment, so the same safety rules (never/claimed/manual/...) apply.
    const addContainerCaches = async (
      root: string,
      relPrefix: string,
      cacheRelPath: string[],
      label: string,
    ): Promise<void> => {
      for (const bundle of await listSubdirs(root)) {
        const dir = path.join(root, bundle, ...cacheRelPath);
        if (!(await isDirectory(dir))) continue;
        candidates.push({
          dir,
          relId: `${relPrefix}/${bundle}`,
          name: `${label}: ${bundle}`,
        });
      }
    };

    if (platform === "darwin") {
      await addSubdirs(path.join(home, "Library", "Caches"), "library-caches");
      await addSubdirs(
        path.join(home, "Library", "Application Support", "Caches"),
        "app-support-caches",
      );
      await addAppChildren(
        path.join(home, "Library", "Application Support"),
        "app-support",
        APP_CHILD_KINDS_DARWIN,
        "App Support",
        // The Caches subdir is scanned wholesale above, not per-app.
        ["Caches"],
      );
      await addProfileChildren(
        path.join(home, "Library", "Application Support"),
        "app-support",
        APP_CHILD_KINDS_DARWIN,
      );
      await addSubdirs(path.join(home, "Library", "Logs"), "logs");
      await addAgedDiagnosticReports(
        path.join(home, "Library", "Logs", "DiagnosticReports"),
      );
      // ~/.cache may be a symlink; readdir uses it as-is (never resolved).
      await addSubdirs(path.join(home, ".cache"), "dot-cache");
      // Sandboxed / Mac App Store apps keep caches in their container, not
      // ~/Library/Caches (CleanMyMac-parity coverage). Only the Caches
      // subpath is targeted, never the app's Data root.
      await addContainerCaches(
        path.join(home, "Library", "Containers"),
        "containers",
        ["Data", "Library", "Caches"],
        "Container",
      );
      await addContainerCaches(
        path.join(home, "Library", "Group Containers"),
        "group-containers",
        ["Library", "Caches"],
        "Group Container",
      );
    } else if (platform === "win32") {
      const local =
        process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
      const roaming =
        process.env.APPDATA || path.join(home, "AppData", "Roaming");

      const temp = path.join(local, "Temp");
      if (await isDirectory(temp)) {
        candidates.push({ dir: temp, relId: "local-temp", name: "Temp" });
      }
      await addAppChildren(
        roaming,
        "appdata",
        APP_CHILD_KINDS_WIN32,
        "AppData",
      );
      await addAppChildren(
        local,
        "local-appdata",
        APP_CHILD_KINDS_WIN32,
        "AppData",
      );
    } else {
      const xdgCache = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
      await addSubdirs(xdgCache, "xdg-cache");

      // Linux Electron/Chromium apps keep caches under the config dir
      // (~/.config/<App>/Cache, Code Cache, ...), not only ~/.cache.
      const xdgConfig =
        process.env.XDG_CONFIG_HOME || path.join(home, ".config");
      await addAppChildren(
        xdgConfig,
        "xdg-config",
        APP_CHILD_KINDS_LINUX,
        "Config",
      );

      // Flatpak per-app caches: ~/.var/app/<id>/cache
      await addAppChildren(
        path.join(home, ".var", "app"),
        "flatpak",
        ["cache"],
        "Flatpak",
      );

      // Snap per-app caches: ~/snap/<name>/current/.cache and common/.cache
      // ("current" is a symlink to the active revision; isDirectory() stats
      // through it).
      await addAppChildren(
        path.join(home, "snap"),
        "snap",
        [path.join("current", ".cache"), path.join("common", ".cache")],
        "Snap",
      );
    }

    // Drop any non-absolute candidate: an empty os.homedir() (stripped env)
    // would otherwise produce paths resolved against the current directory,
    // including the win32 Temp path built from an unset LOCALAPPDATA.
    // The whole-dir DiagnosticReports candidate from addSubdirs is replaced by
    // the aged-files candidate (same relId carries `files`).
    return candidates.filter(
      (candidate) =>
        path.isAbsolute(candidate.dir) &&
        !(candidate.relId === "logs/DiagnosticReports" && !candidate.files),
    );
  }
}

export default new AppCacheDiscoveryCleaner();
