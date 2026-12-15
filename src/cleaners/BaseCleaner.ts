import {
  CleanerModule,
  CacheInfo,
  CacheCategory,
  CategoryBreakdownEntry,
  ClearResult,
  CacheType,
  CacheSelectionCriteria,
  ApprovedPaths,
} from "../types";
import { existsSync, statSync } from "fs";
import { rm, readdir } from "fs/promises";
import { basename, join, resolve } from "path";
import { minimatch } from "minimatch";
import { printVerbose } from "../utils/cli";
import { getCachedDirectorySize } from "../utils/fs";
import { computeVolumeBreakdown, VolumeEntry } from "../utils/volumes";
import { effectiveSafety } from "../safety";

/**
 * Whether `path` is covered by the protected-paths list: a pattern containing
 * `*` or `?` is a glob; anything else protects that path and everything inside
 * it. Shared with cleaners that do not extend BaseCleaner.
 */
export function matchesProtectedPath(
  path: string,
  protectedPaths: string[] = [],
): boolean {
  if (!protectedPaths.length) return false;

  // Normalize separators to forward slashes so matching is consistent on
  // Windows, where resolve() yields backslash paths.
  const normalizedPath = resolve(path).replace(/\\/g, "/");

  for (const protectedPattern of protectedPaths) {
    // Support both exact paths and glob patterns
    if (protectedPattern.includes("*") || protectedPattern.includes("?")) {
      // It's a glob pattern
      if (minimatch(normalizedPath, protectedPattern.replace(/\\/g, "/"))) {
        printVerbose(
          `Path ${path} is protected by pattern: ${protectedPattern}`,
        );
        return true;
      }
    } else {
      // It's an exact path or directory. Compare case-insensitively: on
      // case-insensitive filesystems (default macOS/Windows) a case-
      // mismatched pattern must still protect the path - a missed match
      // here would let explicitly-protected data be deleted.
      const normalizedProtected = resolve(protectedPattern).replace(/\\/g, "/");
      const candidate = normalizedPath.toLowerCase();
      const protectedLower = normalizedProtected.toLowerCase();
      if (
        candidate === protectedLower ||
        candidate.startsWith(protectedLower + "/")
      ) {
        printVerbose(`Path ${path} is protected: ${protectedPattern}`);
        return true;
      }
    }
  }

  return false;
}

export abstract class BaseCleaner implements CleanerModule {
  abstract name: string;
  abstract type: CacheType;
  abstract description: string;

  abstract isAvailable(): Promise<boolean>;
  abstract getCacheInfo(): Promise<CacheInfo>;

  /**
   * Get detailed cache categories with metadata
   */
  async getCacheCategories(): Promise<CacheCategory[]> {
    // Default implementation - override in specific cleaners
    const info = await this.getCacheInfo();
    const categories: CacheCategory[] = [];

    for (const path of info.paths) {
      if (existsSync(path)) {
        const stat = statSync(path);
        const category: CacheCategory = {
          id: `${this.name}-${basename(path)}`,
          name: basename(path),
          description: `Cache directory: ${path}`,
          paths: [path],
          size: await this.getDirectorySize(path),
          lastModified: stat.mtime,
          lastAccessed: stat.atime,
          priority: "normal",
          useCase: "development",
          ageInDays: Math.floor(
            (Date.now() - stat.mtime.getTime()) / (1000 * 60 * 60 * 24),
          ),
        };
        categories.push(category);
      }
    }

    return categories;
  }

  /**
   * Check if a path is protected
   */
  protected isProtectedPath(
    path: string,
    protectedPaths: string[] = [],
  ): boolean {
    return matchesProtectedPath(path, protectedPaths);
  }

  /**
   * Filter paths to exclude protected ones
   */
  protected filterProtectedPaths(
    paths: string[],
    protectedPaths: string[] = [],
  ): string[] {
    if (!protectedPaths.length) return paths;

    const filtered = paths.filter(
      (path) => !this.isProtectedPath(path, protectedPaths),
    );

    const skippedCount = paths.length - filtered.length;
    if (skippedCount > 0) {
      printVerbose(`Skipped ${skippedCount} protected path(s)`);
    }

    return filtered;
  }

  /**
   * Clear cache with selection criteria
   */
  async clear(
    dryRun?: boolean,
    criteria?: CacheSelectionCriteria,
    _cacheInfo?: CacheInfo,
    protectedPaths?: string[],
  ): Promise<ClearResult> {
    const categories = await this.getCacheCategories();
    const filteredCategories = this.filterCategories(categories, criteria);

    let totalSizeBefore = 0;
    let clearedPaths: string[] = [];
    let clearedCategories: string[] = [];
    const breakdown: CategoryBreakdownEntry[] = [];
    const volumeEntries: VolumeEntry[] = [];

    for (const category of filteredCategories) {
      // Filter out protected paths from this category
      const allowedPaths = this.filterProtectedPaths(
        category.paths,
        protectedPaths,
      );

      if (allowedPaths.length > 0) {
        totalSizeBefore += category.size || 0;
        clearedPaths.push(...allowedPaths);
        clearedCategories.push(category.id);
        breakdown.push(this.toBreakdownEntry(category));
        volumeEntries.push({ paths: allowedPaths, size: category.size || 0 });
      } else if (category.paths.length > 0) {
        printVerbose(
          `Skipping category ${category.id} - all paths are protected`,
        );
      }
    }

    // Resolve volumes before clearing: a cleared path may be a symlink whose
    // target realpath() can no longer see once it is gone.
    const volumeBreakdown = await computeVolumeBreakdown(volumeEntries);

    if (!dryRun) {
      // Actual clearing logic would go here
      for (const path of clearedPaths) {
        await this.clearPath(path);
      }
    }

    return {
      name: this.name,
      success: true,
      sizeBefore: totalSizeBefore,
      sizeAfter: dryRun ? totalSizeBefore : 0,
      clearedPaths,
      clearedCategories,
      categoryBreakdown: breakdown.length > 1 ? breakdown : undefined,
      volumeBreakdown,
    };
  }

  /**
   * Clear specific categories
   */
  async clearByCategory(
    categoryIds: string[],
    dryRun?: boolean,
    _cacheInfo?: CacheInfo,
    protectedPaths?: string[],
    allowManualIds?: string[],
    approvedPaths?: ApprovedPaths,
  ): Promise<ClearResult> {
    const categories = await this.getCacheCategories();
    const selectedCategories = categories.filter((c) => {
      if (!categoryIds.includes(c.id)) return false;
      // Manual tier needs explicit consent beyond id selection - checkbox
      // defaults or --categories alone are not confirmation.
      if (effectiveSafety(c) !== "manual") return true;
      const allowed = allowManualIds?.includes(c.id) ?? false;
      if (!allowed) {
        printVerbose(
          `Skipping ${c.id}: manual tier requires explicit confirmation`,
        );
      }
      return allowed;
    });

    let totalSizeBefore = 0;
    let clearedPaths: string[] = [];
    let clearedCategories: string[] = [];
    const breakdown: CategoryBreakdownEntry[] = [];
    const volumeEntries: VolumeEntry[] = [];

    for (const category of selectedCategories) {
      // Filter out protected paths from this category
      // Then, when the caller approved exact paths, keep only those.
      const allowedPaths = this.filterProtectedPaths(
        category.paths,
        protectedPaths,
      ).filter((p) => !approvedPaths || approvedPaths.has(p));

      if (allowedPaths.length > 0) {
        totalSizeBefore += category.size || 0;
        clearedPaths.push(...allowedPaths);
        clearedCategories.push(category.id);
        breakdown.push(this.toBreakdownEntry(category));
        volumeEntries.push({ paths: allowedPaths, size: category.size || 0 });
      } else if (category.paths.length > 0) {
        printVerbose(
          `Skipping category ${category.id} - no path is unprotected and approved`,
        );
      }
    }

    // Resolve volumes before clearing (see clear()).
    const volumeBreakdown = await computeVolumeBreakdown(volumeEntries);

    if (!dryRun) {
      const skipped = new Set<string>();
      for (const path of clearedPaths) {
        // Re-check right before the delete: the rescan above can take long enough for a frozen path
        // to be swapped for a symlink, and clearPath follows links.
        const recheck = approvedPaths?.get(path);
        if (recheck && !(await recheck().catch(() => false))) {
          console.error(`Skipped ${path}: changed since it was approved`);
          skipped.add(path);
          continue;
        }
        await this.clearPath(path);
      }
      clearedPaths = clearedPaths.filter((p) => !skipped.has(p));
    }

    return {
      name: this.name,
      success: true,
      sizeBefore: totalSizeBefore,
      sizeAfter: dryRun ? totalSizeBefore : 0,
      clearedPaths,
      clearedCategories,
      categoryBreakdown: breakdown.length > 1 ? breakdown : undefined,
      volumeBreakdown,
    };
  }

  /**
   * Build a per-category breakdown row, reusing the size the cleaner already
   * computed. effectiveSafety() resolves the tier the same way the manual
   * consent gate does, so the displayed badge and the gate never disagree.
   */
  protected toBreakdownEntry(category: CacheCategory): CategoryBreakdownEntry {
    return {
      id: category.id,
      name: category.name,
      size: category.size ?? 0,
      safety: effectiveSafety(category),
      appKey: category.appKey,
      ageInDays: category.ageInDays,
    };
  }

  /**
   * Filter categories based on criteria
   */
  protected filterCategories(
    categories: CacheCategory[],
    criteria?: CacheSelectionCriteria,
  ): CacheCategory[] {
    // Manual-tier gate applies even without criteria: a manual category is
    // only cleanable with explicit per-id consent via allowManualIds.
    // Force/yes flags never populate that list, so they cannot bypass it.
    const gated = categories.filter((category) => {
      if (effectiveSafety(category) !== "manual") return true;
      const allowed = criteria?.allowManualIds?.includes(category.id) ?? false;
      if (!allowed) {
        printVerbose(
          `Skipping ${category.id}: manual tier requires explicit confirmation`,
        );
      }
      return allowed;
    });

    if (!criteria) return gated;

    return gated.filter((category) => {
      // Safety tier filtering. Manual categories that reached this point
      // carry explicit consent, so the tier filter does not re-drop them.
      if (criteria.safetyTiers && criteria.safetyTiers.length > 0) {
        const tier = effectiveSafety(category);
        if (tier !== "manual" && !criteria.safetyTiers.includes(tier)) {
          return false;
        }
      }

      // Age filtering
      if (
        criteria.olderThanDays !== undefined &&
        category.ageInDays !== undefined
      ) {
        if (category.ageInDays < criteria.olderThanDays) return false;
      }
      if (
        criteria.newerThanDays !== undefined &&
        category.ageInDays !== undefined
      ) {
        if (category.ageInDays > criteria.newerThanDays) return false;
      }

      // Size filtering
      if (criteria.largerThanMB !== undefined && category.size !== undefined) {
        if (category.size < criteria.largerThanMB * 1024 * 1024) return false;
      }
      if (criteria.smallerThanMB !== undefined && category.size !== undefined) {
        if (category.size > criteria.smallerThanMB * 1024 * 1024) return false;
      }

      // Use case filtering
      if (criteria.useCases && criteria.useCases.length > 0) {
        if (!criteria.useCases.includes(category.useCase)) return false;
      }

      // Priority filtering
      if (criteria.priorities && criteria.priorities.length > 0) {
        if (!criteria.priorities.includes(category.priority)) return false;
      }

      // Project-specific filtering
      if (criteria.projectSpecific !== undefined) {
        if (category.isProjectSpecific !== criteria.projectSpecific)
          return false;
      }

      // Category ID filtering
      if (criteria.categories && criteria.categories.length > 0) {
        if (!criteria.categories.includes(category.id)) return false;
      }

      return true;
    });
  }

  /**
   * Get directory size in bytes
   */
  protected async getDirectorySize(path: string): Promise<number> {
    if (!existsSync(path)) return 0;

    // Shared cached sizer: getCacheCategories() reuses sizes that
    // getCacheInfo() already computed instead of re-walking each path.
    return getCachedDirectorySize(path);
  }

  /**
   * Clear a specific path
   */
  protected async clearPath(path: string): Promise<void> {
    if (!existsSync(path)) return;

    try {
      // Native Node.js fs operations: no shell, no injection surface.
      // For directories, delete CONTENTS but keep the directory itself -
      // apps expect their cache dir to still exist on next launch and can
      // fail with ENOENT if it vanishes.
      const stats = statSync(path);
      if (!stats.isDirectory()) {
        await rm(path, { force: true });
        return;
      }

      const entries = await readdir(path);
      await Promise.all(
        entries.map((entry) =>
          rm(join(path, entry), { recursive: true, force: true }),
        ),
      );
    } catch (error) {
      console.error("Failed to clear %s:", path, error);
    }
  }

  /**
   * Detect if a path has been recently used
   */
  protected isRecentlyUsed(path: string, days: number = 7): boolean {
    if (!existsSync(path)) return false;

    try {
      const stat = statSync(path);
      const daysSinceAccess =
        (Date.now() - stat.atime.getTime()) / (1000 * 60 * 60 * 24);
      return daysSinceAccess < days;
    } catch {
      return false;
    }
  }

  /**
   * Detect if a path is project-specific
   */
  protected isProjectSpecific(path: string): boolean {
    // Check if path contains common project indicators
    const projectIndicators = [
      "node_modules/.cache",
      "target/debug",
      "target/release",
      "build/cache",
      ".next/cache",
      ".nuxt/cache",
      "dist/cache",
    ];

    return projectIndicators.some((indicator) => path.includes(indicator));
  }

  /**
   * Get cache priority based on path and usage
   */
  protected getCachePriority(
    path: string,
  ): "critical" | "important" | "normal" | "low" {
    // Critical: Currently active project caches
    if (this.isRecentlyUsed(path, 1)) return "critical";

    // Important: Recently used (within a week)
    if (this.isRecentlyUsed(path, 7)) return "important";

    // Low: Very old caches
    if (!this.isRecentlyUsed(path, 30)) return "low";

    // Normal: Everything else
    return "normal";
  }

  /**
   * Detect use case based on path patterns
   */
  protected detectUseCase(
    path: string,
  ): "development" | "testing" | "production" | "experimental" | "archived" {
    if (path.includes("test") || path.includes("spec")) return "testing";
    if (path.includes("prod") || path.includes("release")) return "production";
    if (path.includes("exp") || path.includes("beta")) return "experimental";
    if (!this.isRecentlyUsed(path, 90)) return "archived";
    return "development";
  }
}
