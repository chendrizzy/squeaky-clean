import { UserConfig, AppCacheGroupAxis } from "../types";
import { resolveStoredHierarchy } from "../utils/groupHierarchy";
import * as fs from "fs";
import path from "path";
import os from "os";

export const defaultConfig: UserConfig = {
  enabledCaches: {
    packageManagers: true,
    buildTools: true,
    browsers: false, // More conservative default
    ides: false, // More conservative default
    system: false, // More conservative default
  },

  tools: {
    // Package managers
    npm: true,
    yarn: true,
    pnpm: true,
    bun: true,
    pip: true,
    cargo: true, // Rust cargo caches can be 5-50GB
    poetry: true, // Python Poetry caches
    pipenv: true, // Python Pipenv caches
    cocoapods: true, // CocoaPods caches (macOS)
    swiftpm: true, // Swift Package Manager caches (macOS)
    nuget: true, // .NET NuGet caches can be 6-100GB
    brew: true, // Homebrew caches (macOS)
    nix: true, // Nix package manager caches

    // Build tools
    webpack: true,
    vite: true,
    nx: true,
    turbo: true,
    flutter: true,
    "node-gyp": true, // Node native addon build caches
    "go-build": true, // Go build caches
    maven: true,
    playwright: true, // Playwright browser binaries can be 1-2GB

    // Browsers
    chrome: false, // More conservative - browser caches can affect user experience
    firefox: false,

    // IDEs
    vscode: true,
    xcode: true, // Xcode can accumulate huge caches
    androidstudio: true,
    jetbrains: false, // More conservative for JetBrains IDEs
    windsurf: true, // Windsurf IDE (Codeium) caches
    cursor: true, // Cursor AI IDE caches
    zed: true, // Zed editor caches

    // System tools
    docker: false, // More conservative - Docker cleanup affects containers
    gradle: true,
    "universal-binary": false, // More conservative - modifies application binaries
    "app-caches": true, // Discovered app caches are tier-gated per category
    tmp: true, // System temp cleaner; active-task-aware so default-on is safe
    "project-artifacts": true, // Inert until toolSettings roots are configured
    "agent-scratch": true, // Inert until toolSettings roots are configured
  },

  // Granular per-tool settings. app-caches ships with display defaults and an
  // empty exclude list; users tune these via `squeaky config -i` or by editing
  // config.json. Display fields are presentational only (they never change what
  // is selected for cleaning); exclude drops matching apps before discovery
  // sizes them and is orthogonal to the manual-consent gate.
  toolSettings: {
    "app-caches": {
      enabled: true,
      display: {
        // Collapsed to a one-line summary by default; expand per run with -v or
        // permanently with display.expand:true. `clean --summary` forces collapse.
        expand: false,
        groupBy: ["tier", "kind", "app"],
        topN: 5,
      },
      exclude: [],
    },
  },

  safety: {
    requireConfirmation: true,
    dryRunDefault: false,
    backupBeforeClearing: false,
    excludeSystemCritical: true,
  },

  customPaths: [],
  protectedPaths: [], // New property

  output: {
    verbose: false,
    showSizes: true,
    useColors: true,
    emojis: "on",
  },

  autoUpdate: {
    enabled: true,
    checkIntervalHours: 24, // check once per day
  },
};

// Simple file-based config store (replaces 'conf' package)
function getConfigDir(): string {
  const platform = process.platform;
  const homeDir = os.homedir();

  if (platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(homeDir, "AppData", "Roaming"),
      "squeaky-clean",
    );
  } else if (platform === "darwin") {
    return path.join(homeDir, "Library", "Preferences", "squeaky-clean");
  } else {
    // Linux/Unix - follow XDG spec
    return path.join(
      process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config"),
      "squeaky-clean",
    );
  }
}

function ensureConfigDir(configDir: string): void {
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
}

class ConfigManager {
  private store: UserConfig;
  private configPath: string;
  private customConfig: UserConfig | null = null;
  private customConfigPath: string | null = null;

  constructor() {
    const configDir = getConfigDir();
    this.configPath = path.join(configDir, "config.json");
    this.store = this.loadStore();
  }

  private loadStore(): UserConfig {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = fs.readFileSync(this.configPath, "utf-8");
        const parsed = JSON.parse(raw);
        return this.deepMerge(defaultConfig, parsed);
      }
    } catch {
      // Corrupted config - use defaults
    }
    return { ...defaultConfig };
  }

  /**
   * Strict read for unattended/destructive paths: a missing file is the
   * defaults, but an unreadable or unparseable one throws instead of silently
   * falling back to defaults (which could widen what an unattended run cleans).
   */
  loadStrict(): UserConfig {
    const file = this.strictPath();
    if (!fs.existsSync(file)) return { ...defaultConfig };
    return this.parseStrict(() => fs.readFileSync(file, "utf-8"));
  }

  /** The --config file when one was loaded, else the default config path. */
  private strictPath(): string {
    return this.customConfigPath ?? this.configPath;
  }

  /** Same as loadStrict with async fs only, so a slow volume cannot block the event loop (the watch tick's deadline timer). */
  async loadStrictAsync(): Promise<UserConfig> {
    let text: string;
    try {
      text = await fs.promises.readFile(this.strictPath(), "utf-8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        return { ...defaultConfig };
      return this.parseStrict(() => {
        throw e;
      });
    }
    return this.parseStrict(() => text);
  }

  private parseStrict(read: () => string): UserConfig {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read());
    } catch (e) {
      throw new Error(
        `Config ${this.strictPath()} is unreadable or corrupt; refusing to use defaults (${(e as Error).message})`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(
        `Config ${this.strictPath()} is not a JSON object; refusing to use defaults`,
      );
    const merged = this.deepMerge(defaultConfig, parsed);
    if (this.customConfigPath) this.customConfig = merged;
    else this.store = merged;
    return merged;
  }

  /** Atomic: temp file in the same dir, then rename. Throws on failure. */
  private saveStore(): void {
    const dir = path.dirname(this.configPath);
    ensureConfigDir(dir);
    const tmp = path.join(dir, `.config.json.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2));
      fs.renameSync(tmp, this.configPath);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* temp may not exist */
      }
      throw e;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private deepMerge(base: any, override: any): any {
    if (!override || typeof override !== "object") return base;
    if (Array.isArray(override)) return override;
    const result = { ...base };
    for (const key of Object.keys(override)) {
      const val = override[key];
      if (
        val !== undefined &&
        val !== null &&
        typeof val === "object" &&
        !Array.isArray(val)
      ) {
        result[key] = this.deepMerge(base[key] || {}, val);
      } else if (val !== undefined) {
        result[key] = val;
      }
    }
    return result;
  }

  loadCustomConfig(configPath: string): void {
    try {
      const resolvedPath = path.resolve(configPath);
      if (!fs.existsSync(resolvedPath)) {
        throw new Error(`Config file not found: ${resolvedPath}`);
      }

      const configContent = fs.readFileSync(resolvedPath, "utf-8");
      this.customConfig = JSON.parse(configContent);
      this.customConfigPath = resolvedPath;
    } catch (error) {
      throw new Error(`Failed to load config from ${configPath}: ${error}`);
    }
  }

  get(): UserConfig {
    // If custom config is loaded, return it instead of the default
    if (this.customConfig) {
      return this.customConfig;
    }
    return this.store;
  }

  set(config: Partial<UserConfig>): void {
    if (this.customConfig) {
      // Update custom config in memory (but don't save to file)
      this.customConfig = { ...this.customConfig, ...config };
    } else {
      this.store = this.deepMerge(this.store, config);
      this.saveStore();
    }
  }

  /**
   * Like set(), but a --config file is written too (atomic temp + rename), so
   * a command whose whole point is saving (watch setup) lands where the
   * background agent will read it. Without --config it is exactly set().
   */
  setPersistent(partial: Partial<UserConfig>): void {
    if (!this.customConfig || !this.customConfigPath) return this.set(partial);
    const merged = this.deepMerge(this.customConfig, partial);
    const file = this.customConfigPath;
    const tmp = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`,
    );
    try {
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
      fs.renameSync(tmp, file);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* temp may not exist */
      }
      throw e;
    }
    this.customConfig = merged;
  }

  /** The --config file path when one was loaded, else null. */
  getCustomConfigPath(): string | null {
    return this.customConfigPath;
  }

  /**
   * Apply runtime-only overrides (session flags such as --json / --verbose /
   * --quiet / --no-color) WITHOUT writing to disk. Using a flag once must not
   * permanently rewrite the user's saved config.
   */
  setEphemeral(partial: Partial<UserConfig>): void {
    if (this.customConfig) {
      this.customConfig = this.deepMerge(this.customConfig, partial);
    } else {
      this.store = this.deepMerge(this.store, partial);
    }
  }

  reset(): void {
    if (this.customConfig) {
      this.customConfig = null;
      this.customConfigPath = null;
    } else {
      this.store = { ...defaultConfig };
      try {
        if (fs.existsSync(this.configPath)) {
          fs.unlinkSync(this.configPath);
        }
      } catch {
        // Ignore errors during reset
      }
    }
  }

  getConfigPath(): string {
    if (this.customConfigPath) {
      return this.customConfigPath;
    }
    return this.configPath;
  }

  // Specific getters for convenience
  isToolEnabled(tool: keyof UserConfig["tools"]): boolean {
    const config = this.get();
    return config.tools?.[tool] ?? defaultConfig.tools[tool] ?? false;
  }

  isCacheTypeEnabled(type: keyof UserConfig["enabledCaches"]): boolean {
    const config = this.get();
    return config.enabledCaches?.[type] ?? defaultConfig.enabledCaches[type];
  }

  shouldRequireConfirmation(): boolean {
    const config = this.get();
    return (
      config.safety?.requireConfirmation ??
      defaultConfig.safety.requireConfirmation
    );
  }

  shouldUseDryRunDefault(): boolean {
    const config = this.get();
    return config.safety?.dryRunDefault ?? defaultConfig.safety.dryRunDefault;
  }

  shouldShowSizes(): boolean {
    const config = this.get();
    return config.output?.showSizes ?? defaultConfig.output.showSizes;
  }

  shouldUseColors(): boolean {
    const config = this.get();
    return config.output?.useColors ?? defaultConfig.output.useColors;
  }

  isVerbose(): boolean {
    const config = this.get();
    return config.output?.verbose ?? defaultConfig.output.verbose;
  }

  getEmojiMode(): "on" | "off" | "minimal" {
    const config = this.get();
    const output = config.output as any;
    return output?.emojis ?? defaultConfig.output.emojis;
  }

  getCustomPaths(): string[] {
    const config = this.get();
    return config.customPaths ?? defaultConfig.customPaths;
  }

  getProtectedPaths(): string[] {
    const config = this.get();
    return config.protectedPaths ?? [];
  }

  // Output format for machine consumption. "json" makes commands suppress
  // human banners and emit structured results; anything else is "text".
  getOutputFormat(): "json" | "text" {
    const config = this.get();
    return config.output?.format === "json" ? "json" : "text";
  }

  // app-caches display preferences (presentational only). Resolves field by
  // field against the built-in defaults so a partial user config still works.
  getAppCacheDisplay(): {
    expand: boolean;
    groupBy: AppCacheGroupAxis[];
    topN: number;
  } {
    const display = this.get().toolSettings?.["app-caches"]?.display;
    const fallback = defaultConfig.toolSettings?.["app-caches"]?.display;
    return {
      expand: display?.expand ?? fallback?.expand ?? false,
      // Coerce legacy single-string or partial values into an ordered
      // hierarchy; undefined falls back to the default (tier -> kind -> app).
      groupBy: resolveStoredHierarchy(display?.groupBy),
      topN: display?.topN ?? fallback?.topN ?? 5,
    };
  }

  // appKey exclude patterns for app-cache discovery (empty when unset). The
  // discovery cleaner applies these before sizing; this getter is the read
  // path for the interactive menu and any display of current excludes.
  getAppCacheExclude(): string[] {
    const exclude = this.get().toolSettings?.["app-caches"]?.exclude;
    return Array.isArray(exclude)
      ? exclude.filter((s): s is string => typeof s === "string")
      : [];
  }

  // Cleaning profile persistence
  getActiveProfile(): string | undefined {
    return this.get().activeProfile;
  }

  setActiveProfile(name: string): void {
    this.set({ activeProfile: name });
  }

  /**
   * Check if fun mode is enabled via environment variable.
   * SQUEAKY_FUN_MODE=1 enables, SQUEAKY_FUN_MODE=0 disables.
   */
  isFunModeEnabled(): boolean {
    const envValue = process.env.SQUEAKY_FUN_MODE;
    if (envValue === "0") return false;
    if (envValue === "1") return true;
    // Default to true if not explicitly set
    return true;
  }

  // Auto-update methods
  isAutoUpdateEnabled(): boolean {
    const config = this.get();
    return (
      config.autoUpdate?.enabled ?? defaultConfig.autoUpdate?.enabled ?? true
    );
  }

  getAutoUpdateCheckInterval(): number {
    const config = this.get();
    return (
      config.autoUpdate?.checkIntervalHours ??
      defaultConfig.autoUpdate?.checkIntervalHours ??
      24
    );
  }

  getLastUpdateCheck(): Date | null {
    const config = this.get();
    const lastCheck = config.autoUpdate?.lastCheck;
    return lastCheck ? new Date(lastCheck) : null;
  }

  setLastUpdateCheck(date: Date): void {
    const currentConfig = this.get();
    this.set({
      ...currentConfig,
      autoUpdate: {
        ...currentConfig.autoUpdate,
        enabled: currentConfig.autoUpdate?.enabled ?? true,
        lastCheck: date.toISOString(),
      },
    });
  }

  shouldCheckForUpdate(): boolean {
    if (!this.isAutoUpdateEnabled()) return false;

    const lastCheck = this.getLastUpdateCheck();
    if (!lastCheck) return true;

    const intervalHours = this.getAutoUpdateCheckInterval();
    const hoursSinceCheck =
      (Date.now() - lastCheck.getTime()) / (1000 * 60 * 60);
    return hoursSinceCheck >= intervalHours;
  }
}

export const config = new ConfigManager();
export { ConfigManager };
