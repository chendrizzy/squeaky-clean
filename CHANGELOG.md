# Changelog

All notable changes to Squeaky Clean will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Real-Time Parallel Progress Tracking** - Live status updates during cache scanning
  - Animated progress indicators showing status of all 25+ tools simultaneously
  - Individual scanner status with elapsed time and cache size
  - Automatic error handling without stopping other scans
  - 100ms refresh rate for smooth real-time updates
  - Minimal overhead (~1-2 KB per scanner, ~0.1% CPU)
  - Available in `sizes` command and `clean --sizes` mode
  - See `docs/PARALLEL_PROGRESS.md` for detailed documentation
- **App-caches breakdown & grouping** - the system-wide `app-caches` cleaner now surfaces a per-app breakdown instead of one opaque line
  - `clean --dry-run` shows a collapsed summary (`5.2 GB · 18 caches · 6 apps · top: …`); add `-v` to expand the full grouped tree
  - `--group-by` (on `clean` and `categories`) accepts a single axis or an ordered **hierarchy** (e.g. `tier,kind,app`) or `none`; the breakdown nests one level per axis. Default is `tier → kind → app`, configurable via `toolSettings.app-caches.display.groupBy`
  - `toolSettings.app-caches.display` (`expand`, `groupBy`, `topN`) and `exclude` (appKey globs such as `com.apple.*`, or a plain whole word such as `spotify`, which matches `com.spotify.client`) are configurable from `config -i` or `config.json`
  - Excludes are applied during discovery before sizing and are orthogonal to the manual-consent gate (excluding an app never relaxes protection on anything kept)
  - `--json` now emits a real machine-readable object for `clean` (including the per-category breakdown) with all human banners suppressed
  - `categories` and `clean -v` now share a single renderer
  - the `config -i` wizard configures the grouping hierarchy (sequential prompts) and offers a **live picker** that scans and lists discovered apps to include/exclude; `SQUEAKY_PROFILE=1` prints discovery phase timings
  - the breakdown is **collapsed to a one-line summary by default**; expand with `-v` or `display.expand: true`, and `clean --summary` forces the collapsed view
- **System temp cleaning (`tmp`), on by default** — reclaims abandoned files across the user's temp roots (`$TMPDIR`/`%TEMP%`, `/tmp`, `/var/tmp`) with active-task-aware filtering so nothing a live process needs is deleted. **This changes `clean --all` behavior on upgrade** (it now also cleans stale temp); preview any run with `clean --dry-run`
  - **Spawn-free heuristics** (no `lsof`, honoring the no-spawns-in-scan invariant): skips sockets/FIFOs/devices/symlinks by file type, skips anything not owned by you, and excludes known socket-wrapper/system names (`ssh-*`, `.X11-unix`, `tmux-*`, `dbus-*`, `systemd-*`, `com.apple.*`, …)
  - **Nested-socket subtree guard** — a directory is skipped entirely if any descendant is a live socket/FIFO/device or was modified within the last 60 minutes (the in-use floor), so a stale-looking folder wrapping a live socket is never removed
  - **Conservative by default** — only user-owned items untouched for 3+ days are cleaned (`probably-safe`/`safe`); recently-touched items (`caution`) are protected unless you run `--profile aggressive`; reclaim more aggressively with `--older-than`
  - **Containment-guarded deletion** — every removal is canonicalized (`realpath`) and asserted to be a strict descendant of a temp root before deletion; symlinks are never followed and a temp root itself is never a target
  - Defers to dedicated cleaners (`go-build`, `pip`) to avoid double-cleaning; tune via `toolSettings.tmp.exclude` (name globs)
- **Dynamic rerouting in `interactive` and `config -i`** - both workflows now loop back to a review/adjust menu instead of forcing a full restart on a wrong pick
  - `squeaky interactive`: after a dry run, choose to clean now, adjust the selection (add/remove individual caches), pick a different selection method, or cancel — a dry-run surprise no longer means restarting the whole command
  - `config -i`: the final review step can jump back to a single step (Output/Safety/Tools/App Caches) to fix one answer instead of discarding the entire wizard
- **`auto --dry-run` and `auto --force`** - preview what smart cleaning would do before it runs, and skip the new confirmation prompt when scripting

### Changed
- **`interactive`/`auto` clear via `include` instead of computing an exclude list** - skips a redundant full-cleaner rescan on every clean/dry-run/preview cycle

### Fixed
- **`clean` no longer thins apps unless asked** - `clean --all`, `--types system` and the interactive pickers never select `universal-binary` (it rewrites installed apps); only `--include universal-binary` does, and `clean` prints a one-line hint pointing at `squeaky ub` when it skipped it. `clean --sizes` now scans only the selected cleaners
- **Honest space reporting for app thinning** - `clean` reported the size of the original binaries (the backup size) as "would be freed" and counted it in the total and "By volume". Thinning savings are now shown as held in backups, excluded from the freed total and per-volume rows, and carried as `heldBytes`/`totalHeld` in `--json`
- **`squeaky ub` keeps 2 GB free** - thinning keeps each original as a backup on the home volume until it is released, so a run could leave that disk nearly full. An app is now skipped (`skipped:low-space`, naming the volume, the space needed and the space free) when thinning it would leave its backup or app volume under 2 GB free; `squeaky ub prune` frees held backups. The check fails closed when free space cannot be read, so thinning needs Node 18.15 or newer
- **`auto` now confirms before deleting** - it was the only destructive command with no confirmation prompt at all; it now matches `clean`'s safety gate (prompts unless `--dry-run` or `--force` is given)
- **`auto --verbose`** - the flag existed but was never read; it now lists cleared paths like `clean`/`interactive` do
- **Session flags no longer persist** - `--json`, `--verbose`, `--quiet`, and `--no-color` are now applied in memory per invocation instead of being written to `config.json`; previously, using `--json` once made every later run emit JSON
- **`categories` respects emoji mode** - the `categories` command now honors `squeaky emojis off` (it previously always printed emoji)
- **`--json` for `clean`** - now produces valid machine-readable output; diagnostics and banners no longer leak onto stdout
- **Tree expansion decoupled from the `verbose` setting** - the app-caches breakdown tree now expands only with a per-run `-v` or the `display.expand` config, not because a persisted `verbose: true` is set (that setting is for diagnostics)
- **Clean command execution** - Fixed `squeaky clean [--option]` incorrectly falling into dry-run behavior when `--dry-run` was not provided
  - Interactive runs now ask for confirmation instead of silently switching to dry-run
  - Non-interactive confirmation-required runs now exit safely with guidance instead of hanging
  - `--force` executes real cleaning and `--dry-run` is only honored when explicitly provided
- **Release dry-run validation** - Fixed npm publish dry-runs hanging in the Homebrew update lifecycle script
- **Test Performance** - Dramatically improved test performance from ~15 minutes to ~1.3 seconds
  - Created `MockCacheManager` for fast unit testing without real filesystem scans
  - Mock cleaners provide pre-computed cache data (npm, yarn, docker, webpack, vscode, chrome, pip)
  - Tests use mocks by default; set `FULL_INTEGRATION_TESTS=true` for real filesystem tests
  - Changed `beforeEach` to `beforeAll` to share CacheManager state between tests
  - Dynamic timeouts: 1s for mocked tests, 60-360s for full filesystem tests
- **Universal Binary** - Added macOS Universal Binary thinner to reclaim space from multi-architecture binaries
- **IDE Cleaners** - Added support for additional IDE caches (cursor, thonny)

### Technical
- Added `src/utils/parallelProgress.ts` - ParallelProgressTracker class
- Added `ParallelProgressTracker` tests with 10 comprehensive test cases
- Added demo script at `examples/progress-demo.ts`
- Added `src/test/mocks/mockCleaners.ts` with MockCacheManager class
- Test suite now runs 189 tests in ~1.3s (previously 38 tests in ~15min)
- Full filesystem tests still available via `FULL_INTEGRATION_TESTS=true npm test`
- Enhanced `CacheManager.getAllCacheInfo()` with optional `showProgress` parameter
- Enhanced `CacheManager.cleanAllCaches()` with optional `showProgress` parameter

## [0.6.4] - 2026-08-18

### Fixed

- **Cache detection no longer requires the tool on PATH.** Ten cleaners (npm,
  yarn, pnpm, bun, cargo, maven, nuget, pipenv, poetry, node-gyp) reported
  "Not detected" when the tool was uninstalled even though their caches sat on
  disk, so `auto --safe` skipped reclaimable space. Detection is now
  tool-on-PATH OR cache-dir-exists; node-gyp additionally checks its platform
  devdir (`~/Library/Caches/node-gyp` on macOS). docker, brew, and nix remain
  CLI-keyed because their cleaning requires the tool's own CLI.
- Universal Binary thinning no longer shell-interprets binary paths (lipo and
  chmod now run without a shell) and preserves the original file mode instead
  of a blanket `chmod +x`.

### Added

- **Per-volume reclaim reporting.** `clean` and `auto` group freed bytes by
  physical volume (realpath-resolved, so caches symlinked onto external
  volumes are attributed where the bytes actually live), and `clean --json`
  carries a `volumes` map. Freed bytes that cannot be tied to a filesystem
  path (e.g. docker) appear under an explicit "(unattributable)" row.
- `ub --exclude <ids>` skips specific apps during `ub --all` for scripted,
  curated thinning runs.

## [0.0.2] - 2025-08-18

### Added:

#### Granular Cache Management
- **Deep cache categorization** with smart separation for common use-cases
- **Cache categories** with detailed metadata:
  - Priority levels (critical, important, normal, low)
  - Use case classification (development, testing, production, experimental, archived)
  - Project-specific vs global cache detection
  - Age tracking with last accessed/modified timestamps
  - Size tracking per category
- **`squeaky categories`** command to visualize cache categories with usage patterns
- **Smart recency detection** to preserve recently-used caches

#### Selection Criteria
- *`--older-than <age>`* - Clean caches older than specified time (e.g., 7d, 2w, 1m)
- *`--newer-than <age>`* - Clean caches newer than specified time
- *`--larger-than <size>`* - Clean caches larger than specified size (e.g., 100MB, 1GB)
- *`--smaller-than <size>`* - Clean caches smaller than specified size
- *`--use-case <case>`* - Target specific use cases (development, testing, production, etc.)
- *`--priority <level>`* - Clean only specified priority levels
- *`--categories <ids>`* - Clean specific category IDs for precise control

#### Enhanced Configuration
- `--config <path>` global option to use custom configuration files
- Per-tool granular settings with category-specific policies
- Global cache policies for automatic cache management:
  - Auto-clean caches older than specified days
  - Preserve recently-used caches
  - Preserve project-specific caches
  - Preserve critical priority caches
- Tool-specific selection criteria in configuration

### Bug Fixes
- fixed `list --sizes` now properly displays cache sizes inline with the list
- fixed `clean --dry-run` now correctly shows what would be cleaned with sizes
- fixed `config --list` now shows actual configuration values instead of help text
- fixed Interactive mode properly detects non-TTY environments and provides helpful alternatives
- fixed Version updated to 0.0.2 as requested

### 🔧 Technical Improvements
- `BaseCleaner` abstract class for consistent cache management across all cleaners
- `NpmEnhancedCleaner` example implementation with detailed categorization
- Type system enhanced with new interfaces for categories and selection criteria
- Better separation of concerns with modular cleaner architecture


---


## [0.0.1b] - 2025-01-18

### Major Features Added

#### 🧙‍♂️ Interactive Configuration Wizard
- Complete interactive configuration wizard with step-by-step setup
- **Step 1**: Output preferences (verbose output, colored output)
- **Step 2**: Safety settings (confirmation requirements)  
- **Step 3**: Tool configuration organized by categories:
  - 📦 Package managers (npm, yarn, pnpm, bun, pip)
  - 🔨 Build tools (webpack, vite, nx, turbo, flutter, gradle)
  - 💻 IDEs (VS Code, Xcode, Android Studio, JetBrains)
  - 🌐 Browsers (Chrome, Firefox development caches)
  - ⚙️ System tools (Docker)
- **Step 4**: Configuration review and confirmation before applying changes
- Launch with: `squeaky config --interactive` or `squeaky config -i`

#### ⚡ Quick Configuration Commands
- `squeaky config --get <key>` - Get specific configuration values
- `squeaky config --set <key=value>` - Set configuration values quickly
- `squeaky config --enable <tool>` - Enable specific cache cleaners
- `squeaky config --disable <tool>` - Disable specific cache cleaners
- `squeaky config --path` - Show configuration file location
- **ENHANCED**: `squeaky config --list` - List all available configuration options

### Improvements

#### Configuration Management
- **IMPROVED**: Better default behavior - `squeaky config` shows current configuration
- **IMPROVED**: More intuitive CLI option structure with short and long forms
- **IMPROVED**: Configuration organized by logical categories for easier management
- **ENHANCED**: Comprehensive help text for all configuration commands

#### User Experience
- **IMPROVED**: More informative error messages for configuration commands
- **IMPROVED**: Better validation of configuration keys and values
- **ENHANCED**: Color-coded output for enabled/disabled tools in configuration display
- **ENHANCED**: Clear indication of configuration file existence and location

### Bug Fixes

#### CLI Interface
- fixed `squeaky config -i` flag now properly launches interactive wizard
- fixed Configuration command now properly handles all option combinations
- fixed Help documentation now accurately reflects available options

### 📖 Documentation

#### README Updates
- **ENHANCED**: Complete documentation of interactive configuration wizard
- **ADDED**: Step-by-step guide for using the configuration wizard
- **ADDED**: Examples of all new CLI configuration commands
- **IMPROVED**: Better organization of configuration documentation

---

## [0.0.1] - 2025-08-17

### Initial Release

**Squeaky Clean 0.0.1** is a comprehensive developer cache cleaning tool that helps you reclaim disk space by intelligently clearing caches from your development environment.

### 🚀 Features

#### Cache Cleaners (18 Total)
- **Package Managers** (5 cleaners)
  - `npm` - NPM package manager cache and temporary files
  - `yarn` - Yarn package manager caches and global store  
  - `pnpm` - PNPM package manager store and caches
  - `bun` - Bun runtime and package manager caches
  - `pip` - Python pip package manager caches and temporary files

- **Build Tools** (6 cleaners)  
  - `webpack` - Webpack build caches and temporary files
  - `vite` - Vite build tool caches and temporary files
  - `nx` - NX monorepo build tool caches
  - `turbo` - Turborepo build system caches
  - `gradle` - Gradle build cache, daemon logs, wrapper distributions, and temporary files
  - `flutter` - Flutter SDK caches, pub cache, and project build artifacts

- **IDEs & Development Environments** (4 cleaners)
  - `vscode` - VS Code extensions cache, workspace storage, logs, and temporary files
  - `xcode` - Xcode cache, derived data, archives, simulators, and device support files  
  - `androidstudio` - Android Studio IDE caches, build files, and gradle wrapper
  - `jetbrains` - JetBrains IDEs (WebStorm, IntelliJ, PhpStorm, etc.) caches and logs

- **Browsers** (2 cleaners)
  - `chrome` - Chrome development tools cache and temporary files
  - `firefox` - Firefox development tools cache and temporary files

- **System Tools** (1 cleaner)
  - `docker` - Docker images, containers, volumes, networks, and build cache

#### CLI Commands
- `squeaky clean` - Clean development caches with flexible filtering options
- `squeaky list` - List available caches and their status with size information
- `squeaky sizes` - Show cache sizes without cleaning
- `squeaky config` - Manage configuration settings interactively
- `squeaky auto` - Automatically clear caches based on smart detection
- `squeaky doctor` - Diagnose potential issues with cache clearing

#### Core Features
- **Smart Detection** - Automatically detects installed tools and available caches
- **Dry Run Mode** - Preview what will be cleaned before making changes (`--dry-run`)
- **Flexible Filtering** - Clean by type (`--types`), include/exclude specific tools
- **Size Reporting** - Shows cache sizes and space that would be freed
- **Cross-Platform** - Works on macOS, Windows, and Linux
- **Safe Operation** - Respects tool-specific cleaning mechanisms when available
- **Beautiful CLI** - Emoji-enhanced output with progress indicators
- **Configuration** - Persistent settings stored in `~/.config/squeaky-clean/config.json`

### 🛠️ Technical Highlights
- **162 Tests** with 87.5% pass rate covering all major functionality
- **Type-Safe** - Full TypeScript implementation with comprehensive type definitions
- **Modular Architecture** - Extensible cleaner system for easy addition of new tools
- **Error Handling** - Graceful handling of permissions, missing tools, and edge cases
- **Performance** - Efficient directory scanning with size estimation for large caches
- **Documentation** - Comprehensive README, testing guide, and inline help

### 🎯 Usage Examples

```bash
# Clean all configured caches
squeaky clean --all

# Clean only package manager caches  
squeaky clean --types package-manager

# Clean all except Chrome cache
squeaky clean --exclude chrome

# Show all caches with sizes
squeaky list --sizes

# Preview what would be cleaned (safe)
squeaky clean --dry-run

# Configure cache preferences interactively
squeaky config --interactive

# Smart automatic cleaning (safe mode)
squeaky auto --safe
```

### 🔧 Installation

```bash
# Install globally via npm
npm install -g squeaky-clean

# Or use directly with npx
npx squeaky-clean clean --all
```

### 📊 Project Stats
- **Package Size**: 70.1 kB compressed, 484.3 kB unpacked
- **Dependencies**: 9 runtime dependencies, all well-maintained
- **Node.js**: Requires Node.js >=16.0.0
- **Files**: 123 files included in package

### 🏗️ Architecture
- **CacheManager**: Orchestrates all cleaning operations
- **CleanerModule Interface**: Consistent API across all cleaners
- **Configuration System**: Type-safe configuration management
- **CLI Framework**: Built with Commander.js for robust command parsing
- **Cross-Platform**: Platform-specific path handling and tool detection

---

**Full Changelog**: [View on GitHub](https://github.com/justinchen/squeaky-clean/releases)
