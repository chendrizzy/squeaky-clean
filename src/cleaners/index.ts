import {
  CleanerModule,
  CacheInfo,
  ClearResult,
  CacheType,
  CacheSelectionCriteria,
} from "../types";
import { config } from "../config";
import { printVerbose, symbols } from "../utils/cli";
import { minimatch } from "minimatch";
import { createParallelTracker } from "../utils/parallelProgress";

// Import all cleaner modules
// Package managers
import npmCleaner from "./npm";
import yarnCleaner from "./yarn";
import pnpmCleaner from "./pnpm";
import bunCleaner from "./bun";
import pipCleaner from "./pip";
import brewCleaner from "./brew";
import nixCleaner from "./nix";
import cargoCleaner from "./cargo";
import poetryCleaner from "./poetry";
import pipenvCleaner from "./pipenv";
import cocoapodsCleaner from "./cocoapods";
import swiftpmCleaner from "./swiftpm";
import nugetCleaner from "./nuget";

// Build tools
import webpackCleaner from "./webpack";
import viteCleaner from "./vite";
import nxCleaner from "./nx";
import turboCleaner from "./turbo";
import flutterCleaner from "./flutter";
import nodeGypCleaner from "./nodeGyp";
import goBuildCleaner from "./goBuild";
import mavenCleaner from "./maven";
import playwrightCleaner from "./playwright";

// IDEs
import xcodeCleaner from "./xcode";
import vscodeCleaner from "./vscode";
import androidStudioCleaner from "./androidstudio";
import jetBrainsCleaner from "./jetbrains";
import windsurfCleaner from "./windsurf";
import cursorCleaner from "./cursor";
import zedCleaner from "./zed";
import antigravityCleaner from "./antigravity";

// Browsers
import chromeCleaner from "./chrome";
import firefoxCleaner from "./firefox";

// System tools
import dockerCleaner from "./docker";
import gradleCleaner from "./gradle";
import universalBinaryCleaner from "./universalBinary";
import shipitCleaner from "./shipit";
import appCachesCleaner from "./appCacheDiscovery";
import tmpCleaner from "./tmp";
import projectArtifactsCleaner from "./projectArtifacts";
import agentScratchCleaner from "./agentScratch";

/** App thinning rewrites installed apps, so `clean` runs it only when --include names it; `squeaky ub` is its command. */
const OPT_IN_ONLY = "universal-binary";

export class CacheManager {
  private cleaners: Map<string, CleanerModule>;

  constructor() {
    this.cleaners = new Map<string, CleanerModule>();

    // Register all cleaner modules
    // Package managers
    this.cleaners.set("npm", npmCleaner);
    this.cleaners.set("yarn", yarnCleaner);
    this.cleaners.set("pnpm", pnpmCleaner);
    this.cleaners.set("bun", bunCleaner);
    this.cleaners.set("pip", pipCleaner);
    this.cleaners.set("brew", brewCleaner);
    this.cleaners.set("nix", nixCleaner);
    this.cleaners.set("cargo", cargoCleaner);
    this.cleaners.set("poetry", poetryCleaner);
    this.cleaners.set("pipenv", pipenvCleaner);
    this.cleaners.set("cocoapods", cocoapodsCleaner);
    this.cleaners.set("swiftpm", swiftpmCleaner);
    this.cleaners.set("nuget", nugetCleaner);

    // Build tools
    this.cleaners.set("webpack", webpackCleaner);
    this.cleaners.set("vite", viteCleaner);
    this.cleaners.set("nx", nxCleaner);
    this.cleaners.set("turbo", turboCleaner);
    this.cleaners.set("flutter", flutterCleaner);
    this.cleaners.set("node-gyp", nodeGypCleaner);
    this.cleaners.set("go-build", goBuildCleaner);
    this.cleaners.set("maven", mavenCleaner);
    this.cleaners.set("playwright", playwrightCleaner);

    // IDEs and development tools
    this.cleaners.set("xcode", xcodeCleaner);
    this.cleaners.set("vscode", vscodeCleaner);
    this.cleaners.set("androidstudio", androidStudioCleaner);
    this.cleaners.set("jetbrains", jetBrainsCleaner);
    this.cleaners.set("windsurf", windsurfCleaner);
    this.cleaners.set("cursor", cursorCleaner);
    this.cleaners.set("zed", zedCleaner);
    this.cleaners.set("antigravity", antigravityCleaner);

    // Browsers
    this.cleaners.set("chrome", chromeCleaner);
    this.cleaners.set("firefox", firefoxCleaner);

    // System tools
    this.cleaners.set("docker", dockerCleaner);
    this.cleaners.set("gradle", gradleCleaner);
    this.cleaners.set("universal-binary", universalBinaryCleaner);
    this.cleaners.set("shipit", shipitCleaner);
    this.cleaners.set("app-caches", appCachesCleaner);
    this.cleaners.set("tmp", tmpCleaner);
    this.cleaners.set("project-artifacts", projectArtifactsCleaner);
    this.cleaners.set("agent-scratch", agentScratchCleaner);
  }

  /**
   * Get all available cleaners
   */
  getAllCleaners(): CleanerModule[] {
    return Array.from(this.cleaners.values());
  }

  /**
   * Get cleaners filtered by type
   */
  getCleanersByType(type: CacheType): CleanerModule[] {
    return this.getAllCleaners().filter((cleaner) => cleaner.type === type);
  }

  /**
   * Get enabled cleaners based on configuration
   */
  getEnabledCleaners(): CleanerModule[] {
    return this.getAllCleaners().filter((cleaner) =>
      config.isToolEnabled(cleaner.name as any),
    );
  }

  /**
   * Get cleaner by name
   */
  getCleaner(name: string): CleanerModule | undefined {
    return this.cleaners.get(name);
  }

  /**
   * The one cleaner selection rule: enabled cleaners, then `types`, then `include` (wins) else `exclude`, then
   * universal-binary is dropped unless `include` names it. `optInSkipped` says the rule dropped it, for the caller's hint.
   */
  selectCleaners(
    options: {
      types?: CacheType[];
      include?: string[];
      exclude?: string[];
    } = {},
  ): { cleaners: CleanerModule[]; optInSkipped: boolean } {
    const { types, include, exclude } = options;
    let cleaners = this.getEnabledCleaners();

    if (types && types.length > 0) {
      cleaners = cleaners.filter((cleaner) => types.includes(cleaner.type));
    }

    if (include && include.length > 0) {
      cleaners = cleaners.filter((cleaner) => include.includes(cleaner.name));
    } else if (exclude && exclude.length > 0) {
      cleaners = cleaners.filter((cleaner) => !exclude.includes(cleaner.name));
    }

    const optInSkipped =
      !include?.includes(OPT_IN_ONLY) &&
      cleaners.some((cleaner) => cleaner.name === OPT_IN_ONLY);
    if (optInSkipped) {
      cleaners = cleaners.filter((cleaner) => cleaner.name !== OPT_IN_ONLY);
    }

    return { cleaners, optInSkipped };
  }

  /**
   * Get cache info for all enabled cleaners
   */
  async getAllCacheInfo(options?: {
    showProgress?: boolean;
    cleaners?: CleanerModule[];
  }): Promise<CacheInfo[]> {
    const enabledCleaners = options?.cleaners ?? this.getEnabledCleaners();
    const protectedPaths = config.getProtectedPaths(); // Get protected paths
    const showProgress = options?.showProgress ?? false;

    printVerbose(
      `${symbols.soap} Scanning ${enabledCleaners.length} selected cache types...`,
    );

    // Create parallel progress tracker if progress display is enabled
    const tracker = showProgress
      ? createParallelTracker(enabledCleaners.map((c) => c.name))
      : null;

    if (tracker) {
      tracker.start();
    }

    let scanResults: (CacheInfo | null)[] = [];

    try {
      // Parallel execution for 10-25x performance improvement
      scanResults = await Promise.all(
        enabledCleaners.map(async (cleaner) => {
          try {
            printVerbose(`Checking ${cleaner.name} caches...`);

            // Update progress: scanning
            if (tracker) {
              tracker.update(cleaner.name, "scanning");
            }

            const info = await cleaner.getCacheInfo();

            // Check if any of the cache's paths are protected
            const isProtected = info.paths.some((cachePath) =>
              protectedPaths.some((protectedPattern) =>
                minimatch(cachePath, protectedPattern, { dot: true }),
              ),
            );

            if (isProtected) {
              printVerbose(`Skipping protected cache: ${cleaner.name}`);
              if (tracker) {
                tracker.update(cleaner.name, "complete", {
                  size: 0,
                });
              }
              return null;
            }

            // Update progress: complete
            if (tracker) {
              tracker.update(cleaner.name, "complete", {
                size: info.size || 0,
              });
            }

            return info;
          } catch (error) {
            printVerbose(
              `Error getting cache info for ${cleaner.name}: ${error}`,
            );

            // Update progress: error
            if (tracker) {
              tracker.update(cleaner.name, "error", {
                error:
                  error instanceof Error
                    ? error.message.substring(0, 50)
                    : "Unknown error",
              });
            }

            return {
              name: cleaner.name,
              type: cleaner.type,
              description: cleaner.description,
              paths: [],
              isInstalled: false,
              size: 0,
            };
          }
        }),
      );
    } finally {
      // Always stop the progress tracker so redraw intervals cannot leak.
      if (tracker) {
        tracker.stop();
      }
    }

    // Filter out null results (protected caches)
    return scanResults.filter((result): result is CacheInfo => result !== null);
  }

  /**
   * Clean caches for enabled cleaners
   */
  async cleanAllCaches(
    options: {
      dryRun?: boolean;
      types?: CacheType[];
      exclude?: string[];
      include?: string[];
      subCachesToClear?: Map<string, string[]>; // New option
      criteria?: CacheSelectionCriteria; // Granular selection incl. safety tiers
      showProgress?: boolean;
    } = {},
  ): Promise<ClearResult[]> {
    const { cleaners } = this.selectCleaners(options);

    const allCacheInfos = await this.getAllCacheInfo({
      showProgress: options.showProgress,
      cleaners,
    }); // Get cache info once for selected cleaners only
    const protectedPaths = config.getProtectedPaths(); // Get protected paths

    const results: ClearResult[] = [];

    printVerbose(`${symbols.soap} Cleaning ${cleaners.length} cache types...`);

    for (const cleaner of cleaners) {
      try {
        printVerbose(`${symbols.soap} Processing ${cleaner.name}...`);
        const cacheInfoForCleaner = allCacheInfos.find(
          (info) => info.name === cleaner.name,
        ); // Find corresponding info

        let result: ClearResult;
        if (
          options.subCachesToClear &&
          options.subCachesToClear.has(cleaner.name)
        ) {
          const categoryIds = options.subCachesToClear.get(cleaner.name)!;
          if (cleaner.clearByCategory) {
            result = await cleaner.clearByCategory(
              categoryIds,
              options.dryRun,
              cacheInfoForCleaner,
              protectedPaths,
              options.criteria?.allowManualIds,
            );
          } else {
            // Fallback if clearByCategory is not implemented for this cleaner
            printVerbose(
              `Warning: ${cleaner.name} does not support granular clearing by category. Clearing all.`,
            );
            result = await cleaner.clear(
              options.dryRun,
              options.criteria,
              cacheInfoForCleaner,
              protectedPaths,
            );
          }
        } else {
          result = await cleaner.clear(
            options.dryRun,
            options.criteria,
            cacheInfoForCleaner,
            protectedPaths,
          );
        }
        results.push(result);

        if (result.success && !options.dryRun) {
          const savedMB =
            ((result.sizeBefore || 0) - (result.sizeAfter || 0)) /
            (1024 * 1024);
          if (savedMB > 0) {
            printVerbose(
              `${symbols.bubbles} ${cleaner.name}: Freed ${savedMB.toFixed(1)} MB`,
            );
          }
        }
      } catch (error) {
        printVerbose(`Error cleaning ${cleaner.name}: ${error}`);
        results.push({
          name: cleaner.name,
          success: false,
          error: error instanceof Error ? error.message : String(error),
          clearedPaths: [],
          sizeBefore: 0,
          sizeAfter: 0,
        });
      }
    }

    return results;
  }

  /**
   * Get total cache sizes by type
   */
  async getCacheSizesByType(): Promise<Record<CacheType, number>> {
    const allCacheInfo = await this.getAllCacheInfo();
    const sizesByType: Record<CacheType, number> = {
      "package-manager": 0,
      "build-tool": 0,
      browser: 0,
      ide: 0,
      system: 0,
      other: 0,
    };

    for (const info of allCacheInfo) {
      sizesByType[info.type] += info.size || 0;
    }

    return sizesByType;
  }

  /**
   * Get summary statistics
   */
  async getSummary(options?: { showProgress?: boolean }): Promise<{
    totalSize: number;
    totalCleaners: number;
    installedCleaners: number;
    enabledCleaners: number;
    sizesByType: Record<CacheType, number>;
  }> {
    const allCacheInfo = await this.getAllCacheInfo({
      showProgress: options?.showProgress,
    });

    // Calculate sizes by type from the same data to avoid double scanning
    const sizesByType: Record<CacheType, number> = {
      "package-manager": 0,
      "build-tool": 0,
      browser: 0,
      ide: 0,
      system: 0,
      other: 0,
    };

    for (const info of allCacheInfo) {
      sizesByType[info.type] += info.size || 0;
    }

    const totalSize = allCacheInfo.reduce(
      (sum, info) => sum + (info.size || 0),
      0,
    );
    const installedCleaners = allCacheInfo.filter(
      (info) => info.isInstalled,
    ).length;
    const enabledCleaners = this.getEnabledCleaners().length;

    return {
      totalSize,
      totalCleaners: this.getAllCleaners().length,
      installedCleaners,
      enabledCleaners,
      sizesByType,
    };
  }
}

// Export singleton instance
export const cacheManager = new CacheManager();
