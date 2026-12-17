# Changelog

All notable changes to Squeaky Clean will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.15] - 2026-12-16

### Fixed

- **`watch review` and tmux/screen.** `squeaky watch review` still runs inside a tmux or screen session you are attached to. It now refuses a session with no attached client (the `tmux new -d` plus `send-keys` route an automated agent could use). If it cannot tell, it refuses.

### Changed

- **`watch setup --config <file>`** now saves the `diskWatch` settings to that file, and the installed launch agent runs with `--config <file>`, so the agent reads the same file you set up.

## [0.6.14] - 2026-12-15

### Added

- **`squeaky watch review` and `squeaky watch defer` (level 2, "ask first").** When a drive is low, `watch review` shows a frozen plan of what would be deleted and deletes only what you approve, in your own terminal. It reads answers from `/dev/tty` only, has no `--yes`, and refuses to run under `script`, `expect` or a coding agent. Items that need a look are never pre-ticked and need the drive name typed. `watch defer` holds a banner for a capped time.
- **`squeaky free --need <size>`** for coding agents: it reports what could be freed and queues a plan for you to review. It never deletes and never approves. Exit codes are 0 (enough), 1 (error), 2 (waiting for review) and 3 (not now).
- **Audit log.** Every approval and delete is appended to a hash-chained `audit.jsonl`; `watch doctor` checks the chain. The setup wizard offers level 2 by default for new drives.

### Security

- Dev dependency `tinypool` is overridden to `^2.1.2` (two critical advisories, dev-only) and the pinned Volta Node moves to 24.22.1.

## [0.6.13] - 2026-12-15

### Added

- **`squeaky watch` (macOS).** Watches free space on each drive and posts a notification when one falls under its minimum. It only notifies and never cleans.
  - `watch setup` is a wizard that sets a minimum per drive and installs the launch agent.
  - `watch install` / `uninstall` manage the `com.squeaky-clean.watch` LaunchAgent (checks every 5 minutes and when a drive mounts); `--print-plist` prints it without installing.
  - `watch check`, `watch status`, `watch doctor`, `watch pause` and `watch resume` for checks, health and snoozing.
  - At most one notice per drive per 24 hours; quiet hours default to 23:00-08:00.

## [0.6.12] - 2026-12-15

### Added

- **`project-artifacts` cleaner.** Finds `target/`, `node_modules/`, `.venv/`, `.next/` and `.turbo/` beside their project files under the roots you configure. Off until you set roots. Only git-ignored, idle folders that no process holds are removed, and it never crosses symlinks.
- **`agent-scratch` cleaner.** Moves idle agent scratch folders to a dated `.squeaky-trash` on the same volume (held, not freed, until purged) and clears old Claude shell snapshots and debug files. Manual tier, so `--force` and profiles never reach it.
- New allowlisted `~/.cache` entries, Chromium-family profile caches and old crash reports.

### Fixed

- `app-caches` `exclude` matches whole name tokens, so `dia` no longer hits `media-tool`. `node-gyp` no longer lists npm's `_cacache`, and cargo, turbo, nx, vite, webpack and npm skip paths owned by `project-artifacts`.

## [0.6.11] - 2026-12-15

### Fixed

- Symlinked caches (for example `~/.bun`) were sized as empty. Sizing now follows the link.
- App-cache discovery looks inside symlinked Application Support folders (for cache folder names only) without double counting.
- `sizes --json` is honoured.
- A corrupt config is refused instead of silently replaced with defaults, and config writes are atomic.
- `clean` and `auto` share one lock with the Universal Binary agent (`--dry-run` takes none), so two runs cannot overlap.

## [0.6.10] - 2026-12-15

### Security

- Cleared the npm audit advisories: `cross-spawn` 7.0.6 to 7.1.2 and `minimatch` to `^11.0.13`.

## [0.6.9] - 2026-11-23

### Fixed

- `ub` resolves an agent home that is a symlink to another location.

## [0.6.8] - 2026-11-21

### Fixed

- The `pip` cleaner bounds its cache probes, so a shim on `PATH` can no longer hang a scan.

### Changed

- Release notes are passed to the publish step as a file, never as script text.

## [0.6.7] - 2026-10-12

### Added

- `ub` skips an app, with the volume and space figures, when thinning it would leave its backup or app volume under 2 GB free; `ub prune` frees held backups. The check needs Node 18.15 or newer and fails closed.

### Fixed

- **`clean` no longer thins apps unless asked.** `clean --all`, `--types system` and the interactive pickers never select `universal-binary` (it rewrites installed apps); only `--include universal-binary` does. `clean --sizes` scans only the selected cleaners.
- **Honest space reporting for app thinning.** Thinning savings are shown as held in backups, excluded from the freed total and per-volume rows, and carried as `heldBytes` / `totalHeld` in `--json`.
- A successful run now lists what it skipped instead of "No cache data found", and `interactive` previews use the same freed figure.

## [0.6.6] - 2026-10-11

### Changed

- **Universal Binary thinning is rebuilt as a hardened engine.** It is journaled and seal-aware, checks each result and rolls back on failure, keeps a verified backup of every original, and takes a run lock that recovers from crashes. It skips auto-ignored vendors and anything it cannot identify, and stops after the first App Management block.
- `ub restore <app>` puts back an app's original binaries from the backup its last thin kept; `ub prune [app]` releases backups early.
- Bundle files are read only when regular, plist parsing is linear-time and heap-bounded, and bundle text is printed with control characters escaped.

### Security

- Dropped the unused `globby` dependency and patched `shell-quote` and `brace-expansion` advisories.
- CI now requires a releasable commit before auto-publishing and lints PR titles.

## [0.6.5] - 2026-08-19

### Changed

- CI maintenance: GitHub Actions and Codecov action bumped, formatting fixes. No change to the CLI.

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

## [0.6.3] - 2026-08-17

### Changed

- Maintenance release: fixed the automated dependency-update job. No user-facing changes.

## [0.6.2] - 2026-07-01

### Added

- **Dynamic rerouting in `interactive` and `config -i`.** Both loop back to a review/adjust menu instead of forcing a restart on a wrong pick. After a dry run, `interactive` lets you clean now, adjust the selection, pick another method or cancel; the `config -i` review step can jump back to a single step.
- **`auto --dry-run` and `auto --force`** to preview smart cleaning and to skip the new confirmation prompt when scripting.

### Changed

- `interactive` and `auto` clear via `include` instead of computing an exclude list, which skips a full rescan on each clean, dry-run or preview.

### Fixed

- `auto` confirms before deleting (it was the only destructive command with no prompt); it now matches `clean`.
- `auto --verbose` lists cleared paths like `clean` and `interactive`.

## [0.6.1] - 2026-06-22

### Added

- **System temp cleaning (`tmp`), on by default.** Reclaims abandoned files in `$TMPDIR`/`%TEMP%`, `/tmp` and `/var/tmp` without touching anything a live process needs. **This changes `clean --all` on upgrade**; preview with `clean --dry-run`.
  - Skips sockets, FIFOs, devices, symlinks and anything not owned by you, plus known socket-wrapper names (`ssh-*`, `tmux-*`, `dbus-*`, `com.apple.*` and others). No `lsof` or other spawns.
  - Skips a folder entirely if a descendant is a live socket/FIFO/device or was modified in the last 60 minutes.
  - Conservative by default: only items untouched for 3+ days; recently touched items need `--profile aggressive`.
  - Every removal is canonicalized and must sit inside a temp root; symlinks are never followed. Tune with `toolSettings.tmp.exclude`.

## [0.6.0] - 2026-06-12

### Added

- **App-caches breakdown and grouping.** The system-wide `app-caches` cleaner shows a per-app breakdown instead of one opaque line.
  - `clean --dry-run` shows a collapsed summary (`5.2 GB · 18 caches · 6 apps · top: …`); add `-v` to expand, or `clean --summary` to force the collapsed view.
  - `--group-by` (on `clean` and `categories`) takes one axis or an ordered hierarchy (for example `tier,kind,app`) or `none`. Default is `tier → kind → app`, configurable via `toolSettings.app-caches.display.groupBy`.
  - `toolSettings.app-caches.display` (`expand`, `groupBy`, `topN`) and `exclude` (appKey globs such as `com.apple.*`, or a whole word such as `spotify`) are configurable from `config -i` or `config.json`. Excludes apply before sizing and never relax protection on anything kept.
  - `--json` for `clean` now emits a real machine-readable object, including the per-category breakdown, with banners suppressed. `categories` and `clean -v` share one renderer.
  - The `config -i` wizard configures the grouping and offers a live picker of discovered apps; `SQUEAKY_PROFILE=1` prints discovery timings.

### Fixed

- Session flags (`--json`, `--verbose`, `--quiet`, `--no-color`) apply in memory per run instead of being written to `config.json`; previously one `--json` run made every later run emit JSON.
- `categories` respects `squeaky emojis off`.
- The app-caches tree expands only with `-v` or `display.expand`, not because a saved `verbose: true` is set.

## [0.5.0] - 2026-06-11

### Added

- 4-tier cache safety: every cache is rated safe, probably-safe, caution or manual. Manual items are never cleaned without your explicit consent, even with `--force`.
- System-wide and sandboxed app-cache discovery (the `app-caches` cleaner).

### Fixed

- Cross-platform hardening: Windows path handling for protected paths, and Linux discovery that no longer depends on XDG settings.

## [0.4.12] - 2026-05-24

### Fixed

- **`clean` runs real cleaning when `--dry-run` is not given.** `squeaky clean [--option]` could fall into dry-run. Interactive runs now ask for confirmation, non-interactive runs that need confirmation exit with guidance instead of hanging, and `--force` executes for real.
- npm publish dry-runs no longer hang in the Homebrew update lifecycle script.

## [0.4.0] - 2025-12-08

### Added

- **Real-time parallel progress tracking.** Live status for all 25+ tools while scanning, with per-scanner elapsed time, size and error state, refreshed every 100 ms. Available in `sizes` and `clean --sizes`. See `docs/PARALLEL_PROGRESS.md`.

## [0.1.9] - 2025-12-04

### Added

- **Universal Binary** thinner for macOS, to reclaim space from multi-architecture binaries.
- Cleaners for more IDE caches (cursor, thonny).

### Changed

- Test suite uses `MockCacheManager` by default (about 1.3 s instead of about 15 min); set `FULL_INTEGRATION_TESTS=true` for the real filesystem tests.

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

- _`--older-than <age>`_ - Clean caches older than specified time (e.g., 7d, 2w, 1m)
- _`--newer-than <age>`_ - Clean caches newer than specified time
- _`--larger-than <size>`_ - Clean caches larger than specified size (e.g., 100MB, 1GB)
- _`--smaller-than <size>`_ - Clean caches smaller than specified size
- _`--use-case <case>`_ - Target specific use cases (development, testing, production, etc.)
- _`--priority <level>`_ - Clean only specified priority levels
- _`--categories <ids>`_ - Clean specific category IDs for precise control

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
