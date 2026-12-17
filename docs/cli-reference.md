# CLI Reference

Complete reference for all Squeaky Clean commands and options.

## Table of Contents

- [Global Options](#global-options)
- [Commands Overview](#commands-overview)
- [Configuration Commands](#configuration-commands)
- [Cache Management Commands](#cache-management-commands)
- [Utility Commands](#utility-commands)
- [Update Command](#squeaky-update)
- [Universal Binary Command](#squeaky-ub)
- [Other Commands](#other-commands)
- [Examples](#examples)

---

## Global Options

These options are available for all commands:

### `-v, --verbose`

Enable verbose output with detailed information about operations.

```bash
squeaky clean --verbose
squeaky config --verbose
```

### `--no-color`

Disable colored output (useful for CI/CD environments or terminals that don't support colors).

```bash
squeaky clean --no-color
squeaky list --no-color
```

### `--help`

Show help information for any command.

```bash
squeaky --help
squeaky config --help
squeaky clean --help
```

### `--version`

Display the current version of Squeaky Clean.

```bash
squeaky --version
```

---

## Commands Overview

The CLI is the canonical terminal surface for the shared Squeaky Clean engine. The macOS Raycast extension uses the same published package for inspection, dry runs, and profile-based cleaning; see [Raycast Extension & Platform Notes](raycast-extension.md).

### Core Commands

- [`config`](#squeaky-config) - Configuration management with interactive wizard
- [`profile`](#squeaky-profile) - Show or set the active cleaning profile
- [`clean`](#squeaky-clean) - Clean development caches
- [`list`](#squeaky-list) - List available caches
- [`sizes`](#squeaky-sizes) - Show cache sizes

### Utility Commands

- [`doctor`](#squeaky-doctor) - Diagnose issues
- [`auto`](#squeaky-auto) - Smart automatic cleaning
- [`interactive`](#squeaky-interactive) - Interactive cache selection
- [`update`](#squeaky-update) - Check for and install updates
- [`ub`](#squeaky-ub) - Thin Universal Binaries on Apple Silicon
- [`watch`](#squeaky-watch) - Notify when a drive runs low (macOS; never cleans)
- [`free`](#squeaky-free) - Ask for free space on a level-2 drive (for coding agents)
- [Other commands](#other-commands) - Cache categories, emoji mode, config doctor, ub restore/prune

---

## Configuration Commands

### `squeaky config`

Manage configuration settings for Squeaky Clean.

**Default Behavior**: Shows current configuration when no options are provided.

```bash
# Show current configuration
squeaky config
```

#### Options

##### `-i, --interactive`

Launch the interactive configuration wizard with step-by-step setup.

```bash
squeaky config --interactive
squeaky config -i
```

**Wizard Steps:**

1. **📝 Output Preferences** - Verbose output, colors
2. **🔒 Safety Settings** - Confirmation requirements
3. **🔧 Tool Configuration** - Enable/disable tools by category
4. **📋 Review & Apply** - Preview and confirm changes

##### `-p, --path`

Show the location of the configuration file.

```bash
squeaky config --path
```

##### `-l, --list`

List all available configuration options and commands.

```bash
squeaky config --list
```

Includes auto-update status (enabled/disabled, interval, last check), safety settings, output preferences, and tool enablement by category.

##### `-g, --get <key>`

Get a specific configuration value.

```bash
# Get verbose setting
squeaky config --get verbose

# Get color setting
squeaky config --get colors

# Get nested values
squeaky config --get output.verbose
```

##### `-s, --set <key=value>`

Set a specific configuration value.

```bash
# Enable verbose output
squeaky config --set verbose=true

# Disable colors
squeaky config --set colors=false

# Boolean values are automatically parsed
squeaky config --set verbose=false
```

##### `-e, --enable <tool...>`

Enable one or more cache cleaner tools (space-separated).

```bash
# Enable Docker cleaner
squeaky config --enable docker

# Enable multiple tools at once
squeaky config --enable xcode chrome universal-binary
```

##### `-d, --disable <tool...>`

Disable one or more cache cleaner tools (space-separated).

```bash
# Disable Docker cleaner
squeaky config --disable docker

# Disable browser cleaners together
squeaky config --disable chrome firefox
```

##### `-r, --reset`

Reset configuration to default settings.

```bash
squeaky config --reset
```

**⚠️ Warning**: This will restore all settings to defaults and re-enable all tools.

#### Available Tools

**Package Managers**: `npm`, `yarn`, `pnpm`, `bun`, `pip`
**Build Tools**: `webpack`, `vite`, `nx`, `turbo`, `flutter`, `gradle`
**IDEs**: `vscode`, `xcode`, `androidstudio`, `jetbrains`
**Browsers**: `chrome`, `firefox`
**System Tools**: `docker`, `app-caches`, `tmp`

> **`tmp`** (on by default) cleans abandoned files in your temp roots (`$TMPDIR`/`%TEMP%`, `/tmp`, `/var/tmp`) with active-task-aware filtering: it skips sockets/FIFOs/devices/symlinks, anything not owned by you, known socket-wrapper names (`ssh-*`, `tmux-*`, …), and any folder containing a live socket or a file touched in the last 60 minutes. By default it removes only user-owned items untouched for **3+ days** (`probably-safe`/`safe`); recently-touched items are protected unless you run `--profile aggressive`. Tune with `toolSettings.tmp.exclude` (name globs); disable with `clean --all --exclude tmp` or `tmp: false` in config.

---

### `squeaky profile`

Show or set the active cleaning profile. The profile decides which [safety tiers](#safety--profile-options) are cleaned without per-item confirmation.

```bash
# Show the active profile and all available profiles
squeaky profile

# Persist a profile (stored as activeProfile in your config)
squeaky profile conservative
squeaky profile balanced
squeaky profile aggressive
```

**Available Profiles:**

| Profile              | Tiers cleaned                | Description                                                          |
| -------------------- | ---------------------------- | -------------------------------------------------------------------- |
| `conservative`       | safe                         | Only caches that are definitely safe to clean                        |
| `balanced` (default) | safe, probably-safe          | Safe caches plus regenerable ones that may cost a slower next launch |
| `aggressive`         | safe, probably-safe, caution | Everything except manual-confirmation items                          |

The persisted profile applies to every `squeaky clean` run unless overridden per run with `clean --profile <name>` or `clean --safety <tiers>`.

---

## Cache Management Commands

### `squeaky clean`

Clean development caches based on configuration and options.

```bash
# Basic usage - clean all configured caches
squeaky clean

# Clean all with confirmation
squeaky clean --all
```

#### Options

##### `-a, --all`

Clean all configured caches (respects enable/disable settings). App thinning (`universal-binary`) is never part of `--all` or `--types`: it rewrites installed apps, so `clean` runs it only when `--include` names it. Use `squeaky ub` for thinning.

```bash
squeaky clean --all
```

##### `--group-by <hierarchy>`

Group the app-caches breakdown by a single axis, an ordered comma-list hierarchy (e.g. `tier,kind,app`), or `none`. The breakdown nests one level per axis. Default is `tier → kind → app`. The tree is collapsed to a summary by default; add `-v` (or set `display.expand`) to expand, and `--summary` forces the collapsed view. Use `--json` for a machine-readable object. Configure defaults via `toolSettings.app-caches.display`.

```bash
# Expand app-caches grouped by safety tier
squeaky clean --dry-run --include app-caches -v --group-by tier

# Machine-readable output (banners suppressed)
squeaky clean --dry-run --json
```

##### `-t, --types <types>`

Clean only specific cache types (comma-separated).

**Available Types:**

- `package-manager` - npm, yarn, pnpm, bun, pip
- `build-tool` - webpack, vite, nx, turbo, flutter, gradle
- `ide` - VS Code, Xcode, Android Studio, JetBrains
- `browser` - Chrome, Firefox
- `system` - Docker

```bash
# Clean only package managers
squeaky clean --types package-manager

# Clean package managers and build tools
squeaky clean --types package-manager,build-tool

# Clean all types except browsers
squeaky clean --types package-manager,build-tool,ide,system
```

##### `-e, --exclude <tools>`

Exclude specific tools from cleaning (comma-separated).

```bash
# Clean all except Chrome
squeaky clean --exclude chrome

# Clean all except Chrome and Docker
squeaky clean --exclude chrome,docker

# Clean package managers except yarn
squeaky clean --types package-manager --exclude yarn
```

##### `--include <tools>`

Clean only the listed tools (comma-separated). Overrides `--all` and `--exclude`. This is the only way `clean` runs `universal-binary`; its savings are reported as held in backups (released by the next squeaky run after 3 days, or now with `squeaky ub prune`), not as freed space.

```bash
# Run only the system-wide app cache discovery cleaner
squeaky clean --include app-caches

# Only npm and docker
squeaky clean --include npm,docker
```

##### `-d, --dry-run`

Preview what would be cleaned without actually cleaning.

```bash
# Safe preview of all operations
squeaky clean --all --dry-run

# Preview specific types
squeaky clean --types build-tool --dry-run
```

##### `-f, --force`

Skip confirmation prompts (use with caution).

```bash
# Clean without confirmation
squeaky clean --all --force

# Useful for automation/CI
squeaky clean --types package-manager --force
```

##### `-s, --sizes`

Show cache sizes before cleaning (slower but more informative).

```bash
# Show sizes during cleaning
squeaky clean --all --sizes

# Combine with dry-run for size reports
squeaky clean --all --sizes --dry-run
```

#### Granular Selection Options

These options filter _which_ cache categories get cleaned:

##### `--older-than <age>` / `--newer-than <age>`

Filter by cache age (e.g., `7d`, `2w`, `1m`).

```bash
squeaky clean --older-than 7d
```

##### `--larger-than <size>` / `--smaller-than <size>`

Filter by cache size (e.g., `100MB`, `1GB`).

```bash
squeaky clean --larger-than 500MB
```

##### `--use-case <case>`

Target specific use cases: `development`, `testing`, `production`, `experimental`, `archived`.

##### `--priority <level>`

Clean only the specified priority: `critical`, `important`, `normal`, `low`.

##### `--categories <ids>`

Clean specific category IDs (comma-separated). Use `squeaky categories` to discover IDs.

```bash
squeaky categories --tool npm
squeaky clean --categories npm-logs,npm-metrics
```

##### `--sub-caches <cleaner:category,...>`

Clean specific sub-caches within a cleaner.

```bash
squeaky clean --sub-caches xcode:DerivedData,npm:logs
```

#### Safety & Profile Options

Every cache category carries one of four safety tiers:

| Tier            | Meaning                                                                               |
| --------------- | ------------------------------------------------------------------------------------- |
| `safe`          | Regenerated transparently; no observable downside to cleaning                         |
| `probably-safe` | Regenerable; apps may start slower or re-download data once                           |
| `caution`       | May lose useful state (offline content, large re-downloads) or upset running apps     |
| `manual`        | User-data adjacent; requires explicit per-item confirmation, never cleaned implicitly |

##### `--profile <name>`

Cleaning profile to apply for this run: `conservative`, `balanced`, or `aggressive`. Overrides the persisted profile (see [`squeaky profile`](#squeaky-profile)).

```bash
squeaky clean --all --profile conservative
```

##### `--safety <tiers>`

Comma-separated safety tiers to clean (`safe`, `probably-safe`, `caution`, `manual`). Overrides `--profile` and the persisted profile.

```bash
squeaky clean --all --safety safe,caution
```

##### `--allow-manual <ids>`

Comma-separated category IDs consenting to manual-tier cleaning.

Manual-tier categories are **never cleaned implicitly**: no profile includes them, and `--force` cannot bypass the consent gate. Consent per category interactively when prompted, or pass IDs explicitly:

```bash
# Find manual-tier category IDs first
squeaky categories --tool app-caches

# Then consent explicitly
squeaky clean --include app-caches --allow-manual <category-id>
```

---

### `squeaky list`

List available caches and their status.

```bash
# Basic list
squeaky list

# List with aliases
squeaky ls
```

#### Options

##### `-s, --sizes`

Include cache sizes (slower due to directory scanning).

```bash
squeaky list --sizes
squeaky ls -s
```

##### `-t, --type <type>`

Filter by specific cache type.

```bash
# Show only package managers
squeaky list --type package-manager

# Show only build tools
squeaky list --type build-tool
```

---

### `squeaky sizes`

Show cache sizes without cleaning anything.

```bash
# Show all cache sizes
squeaky sizes
```

#### Options

##### `-t, --type <type>`

Filter by specific cache type.

```bash
squeaky sizes --type package-manager
```

##### `--json`

Output sizes in JSON format (useful for scripting).

```bash
squeaky sizes --json
squeaky sizes --type build-tool --json
```

---

## Utility Commands

### `squeaky doctor`

Diagnose potential issues with cache detection and cleaning.

```bash
squeaky doctor

# Alias
squeaky dr
```

**Checks performed:**

- Tool detection and availability
- Cache directory accessibility
- Permission issues
- Configuration validity
- Common installation problems

---

### `squeaky auto`

Smart automatic cache cleaning based on detection.

```bash
squeaky auto
```

#### Options

##### `-s, --safe`

Only clean caches that are definitely safe to clear.

```bash
squeaky auto --safe
```

##### `-a, --aggressive`

Include more cache types in automatic cleaning.

```bash
squeaky auto --aggressive
```

---

### `squeaky interactive`

Interactive cache selection and cleaning with guided prompts.

```bash
squeaky interactive

# Alias
squeaky i
```

#### Options

##### `-v, --verbose`

Enable verbose output during interactive mode.

```bash
squeaky interactive --verbose
```

**Features:**

- Visual cache selection
- Size information
- Category-based organization
- Safe preview before cleaning

---

### `squeaky update`

Check for and install updates, or manage background update checks.

```bash
# Check for updates and install if available
squeaky update

# Only check without installing
squeaky update --check

# Re-enable background update checks (every 24h by default)
squeaky update --auto-on
```

#### Options

##### `-c, --check`

Only check for updates without installing.

##### `--auto-on`

Enable automatic update checks on startup. (aliases: `--enable-auto`, `--enable-auto-update`)

##### `--auto-off`

Disable automatic update checks. (aliases: `--disable-auto`, `--disable-auto-update`)

---

### `squeaky ub`

Thin Universal Binaries on Apple Silicon by removing unused x86_64 code.

Each original is kept as a backup on your home volume until it is released. An app is skipped (`skipped:low-space`, with the volume, the space needed and the space free) when thinning it would leave its backup or app volume under 2 GB free; `squeaky ub prune` frees held backups. Thinning needs Node 18.15 or newer to read free space and skips every app otherwise.

```bash
# List Universal Binaries without modifying
squeaky ub --list

# Thin all detected binaries without prompts
squeaky ub --all --force

# Safe preview
squeaky ub --dry-run
```

#### Options

##### `-a, --all`

Thin all detected Universal Binaries without prompting.

##### `-l, --list`

List Universal Binaries without thinning.

##### `-d, --dry-run`

Show what would be thinned without making changes.

##### `-f, --force`

Skip confirmation prompts when thinning.

### `squeaky watch`

Watch free space on each chosen drive and post a notification when one is under its minimum. macOS only: on other platforms every subcommand prints "squeaky watch is macOS-only for now" and exits 1. **The agent never cleans:** deletes happen only in `squeaky watch review`, which you run and approve yourself in your own terminal (level 2).

The LaunchAgent `com.squeaky-clean.watch` runs `squeaky watch check --background` every 5 minutes and when a drive mounts. A background tick only reads free space (no scan, no network update check). A drive is low when free space is under its minimum, and ok again only when it is 10 % above it. A low drive gets one banner, then at most one more every 24 hours; banners due in quiet hours (default 23:00-08:00) are sent after them, and none in the first 10 minutes after boot. Drives in one APFS container share one free figure and one banner, using the strictest minimum.

The global `--json` works with `status`, `check` and `doctor`.

```bash
squeaky watch setup   [--drive <uuid|name>=<GiB>]... [--level 0|1|2] [--notify banner|off]
                      [--quiet-hours 23:00-08:00|none] [--exclude <drive>:<cleaner>]...
                      [--yes] [--no-install] [--print-plist]
squeaky watch status
squeaky watch check   [--background] [--dry-run]
squeaky watch install [--print-plist]
squeaky watch uninstall [--purge]
squeaky watch doctor
squeaky watch pause   [--for 1h|8h|1d|7d]
squeaky watch resume
squeaky watch review  [planId] [--dry-run]
squeaky watch defer   <planId> [--for 1h|4h|1d|7d]
squeaky free          --need <size> [--volume <path>] [--timeout <s>] [--json]
```

#### `setup`

Lists the mounted drives (and configured drives that are offline), asks for each drive's minimum free space in GiB, sends a test notification and asks "Did you see it?" (trying `terminal-notifier`, then `osascript`), shows which drives would alert now, then saves `diskWatch` in the config and installs the agent. The minimum is the `df` figure, lower than Finder's "available" (which counts purgeable space). Pre-filled minimums: 15 GiB for the internal drive, 50 GiB for a drive named CHENDRIX, 100 GiB for one named BOLT, and 5 % of the size (between 10 and 50 GiB) for any other drive.

- `--drive <uuid|name>=<GiB>` - minimum for one drive (repeatable).
- `--level 0|1|2` - 0 watches without notifying; 1 notifies (default for `--yes`); 2 "ask first": the banner says `Run: squeaky watch review`. The wizard asks once for drives that have no level yet and offers "Ask first" first; drives already configured keep their level.
- `--notify banner|off` - `off` records state but posts nothing.
- `--quiet-hours HH:MM-HH:MM|none` - hold banners in this window.
- `--exclude <drive>:<cleaner>` - leave a cleaner out of that drive's estimate (repeatable). Cleaners: `app-caches`, `tmp`, `go-build`, `node-gyp`, `jetbrains`, `project-artifacts`, `agent-scratch`.
- `--yes` - no prompts: watch every detected drive with the pre-filled or `--drive` minimums. It never picks a notifier for you; run `setup` without `--yes` once to choose one.
- `--no-install` - save the config only.
- `--print-plist` - print the LaunchAgent plist.
- `--config <file>` (global option) - save `diskWatch` to that file (written atomically) instead of the default config. The installed agent runs `--config <file> watch check --background`, so it reads the same file.

#### `status`

One row per watched drive: name, short id, mounted or offline, free, minimum, ok/low, level, the estimate and its age, last and next allowed notification. The header shows whether the agent is loaded (or broken, with its last exit code), any pause, whether a clean is running, the notifier and the watch home. A low drive whose estimate is older than 24 hours is measured again (a dry run). For a level-2 drive (`level ask`) it also shows the plan (ready and needs-a-look bytes, age, expiry, or who deferred it until when), the last `free --need`, and the last review run with its free-space change. `status` never posts a notification.

#### `check`

Checks every watched drive now, posts any notification that is due and measures low drives whose estimate is older than 24 hours. `--background` is the agent's tick (no scan). `--dry-run` prints the decision and writes and posts nothing.

#### `install` / `uninstall`

`install` writes `~/Library/LaunchAgents/com.squeaky-clean.watch.plist` and loads it with `launchctl bootstrap`. It needs a logged-in desktop session (not SSH), and node and squeaky-clean on the internal drive (the Homebrew `opt` paths survive `brew upgrade`). `uninstall` unloads and removes the plist and sets `diskWatch.enabled` to false; config and history are kept. `--purge` also removes the watch home. **Run `squeaky watch uninstall` before `brew uninstall squeaky-clean`.**

#### `doctor`

Read-only checks: config, plist and `plutil -lint`, agent loaded and its last exit code, node and cli.js present and on the internal drive, Homebrew version, watch home (`~/Library/Application Support/squeaky-clean-watch`, mode 700), log folder (`~/Library/Logs/squeaky-clean`), the saved notifier, log sizes, the `audit.jsonl` chain (and any run that started without ending), `queue.json`, and whether the agent home that `review` needs is reachable. Exits 1 when a check fails.

Config keys added with level 2: `diskWatch.defaults.snoozeHours` (default 4, 1-168: the default defer length and the cap for a defer made without a terminal) and `diskWatch.defaults.minUsefulGiB` (default 1: below this no plan is queued). Downgrading to a release without level 2 is not supported.

#### `review`

Approves deletes for a level-2 drive. Only you, in your own terminal:

1. It refuses when any parent process is `script`, `expect`, `unbuffer`, `python*` or a coding agent (`claude`, `codex`), and when `/dev/tty` cannot be opened. Inside tmux or screen it runs only when a client is attached to the session; a detached session (the `tmux new -d` plus `send-keys` route) is refused, and so is any case where it cannot tell (an error, a timeout, or missing `TMUX`/`STY`). Answers are read from `/dev/tty`, never from stdin. There is no `--yes` and no `--force`. Each prompt times out after 10 minutes.
2. It picks the plan (the `planId` argument, the only plan, or a list) or, for a low level-2 drive with none, scans it read only and queues a plan. A plan lists the allowlisted cache folders on that drive with their tier and size; it expires after 24 hours.
3. It shows a summary by cleaner and tier, the 15 biggest items and how many folders were not offered.
4. Choose **Approve all ready**, **Pick** (groups, ready ones pre-ticked; expand a group for single items, 50 rows at most), **Defer** (1h / snoozeHours / 1d / 7d) or **Cancel**.
5. Confirm: `y` when only ready items are ticked; type the drive name when a caution or manual item is ticked (3 tries).
6. Only then it takes `agent.lock` (shared with `clean`, `auto` and UB thinning; it lives in the agent home, so BOLT must be mounted) and `queue.lock`, checks that the plan and the drive are unchanged, and deletes. Before each cleaner's batch it rescans that cleaner, drops items whose tier or folders changed, re-checks the drive's identity and every path's realpath, and deletes only the approved paths.
7. It prints folders cleared, not cleared, dropped as changed and not reached, and free space before and after. Exit 0 when the pass finished, 1 when it stopped early.

`--dry-run` stops after the confirmation and prints what would be deleted. It writes nothing (no plan, no audit line).

Every approval, defer and batch is appended to `audit.jsonl` in the watch home: one JSON line each, chained by sha256 (`watch doctor` checks the chain). The chain detects edits; it does not stop a same-user process from rewriting the whole file.

#### `defer`

Holds a plan's banner until the time given. `watch defer` cannot tell you from a script or agent, so it is always capped: the length at `snoozeHours`, and a third `watch defer` in a row is refused (exit 3, "defer again from your own terminal"). For a longer defer use Defer in `watch review`, which is not capped and resets the count. `status` shows "deferred by cli" or "deferred by tty".

#### `squeaky free`

For coding agents that need disk space. It never deletes, approves, opens `/dev/tty` or posts a notification.

```bash
squeaky free --need 20GiB [--volume <path>] [--timeout 90] [--json]
```

- `--need` - binary units: `20GiB` = `20GB` = 20 × 1024³ bytes; `1TiB` works too.
- `--volume` - a path on the drive (default: the current folder).
- `--timeout` - seconds for the whole run (default 90).

| Exit | `status`           | Meaning                                                                                                                                                                                     |
| ---- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `enough`           | the drive already has `need` free                                                                                                                                                           |
| 2    | `pending-approval` | a plan is queued; ask the owner to run `squeaky watch review`, then run `free` again with the same `--need`. Has `canFree`, `needsLook`, `shortfall` and a per-cleaner summary              |
| 2    | `deferred`         | the owner deferred this drive until `deferredUntil`                                                                                                                                         |
| 3    | `cannot-free`      | not now; `reason` is one of `not-watched`, `level-0`, `level-1`, `queue-busy`, `agent-busy`, `scan-timeout`, `below-minimum`, `cannot-free`, and `retry` says whether trying later can help |
| 1    | `error`            | bad `--need`, invalid config, or not macOS                                                                                                                                                  |

Without a terminal on stdout the output has sizes per cleaner and tier only: no paths and no category ids (`--json` too). A live plan is reused without a rescan.

#### `pause` / `resume`

`pause` stops notifications until `resume`, or for `--for` (`1h`, `8h`, `1d`, `7d`, or any `<n>h` / `<n>d`). Setting `SQUEAKY_WATCH_OFF=1` in the agent's environment also stops it.

---

## Other Commands

### `squeaky categories`

Alias `cats`. Show cache categories with usage patterns and safety tiers. Options: `-t, --tool <tool>`, `--type <type>`, `-v, --verbose`, and `--group-by <hierarchy>` (a single axis, an ordered list such as `tier,kind,app`, or `none`). Use it to find the IDs for `clean --categories`.

### `squeaky emojis <mode>`

Set emoji output to `on`, `off` or `minimal`.

### `squeaky config doctor`

Migrate a legacy config to the current format. Options: `-i, --input <path>`, `-o, --output <path>`, `--dry-run`. `squeaky doctor` runs the same migration as part of its checks.

### `squeaky ub restore <app>` and `squeaky ub prune [app]`

`restore` puts back an app's original binaries from the backup its last thin kept (pass the path to the `.app`). `prune` releases held backups early: one app's, or every app's with `--all`.

### Global options not listed above

`-q, --quiet` suppresses non-essential output, `--config <path>` uses a custom config file, and `--json` prints machine-readable output where a command supports it.

---

## Examples

### Configuration Examples

```bash
# First-time setup
squeaky config --interactive

# Quick enable/disable
squeaky config --enable docker chrome
squeaky config --disable chrome firefox

# Bulk configuration
squeaky config --set verbose=true
squeaky config --set colors=true

# Check current settings
squeaky config
squeaky config --get verbose
```

### Cleaning Examples

```bash
# Safe exploration
squeaky list --sizes
squeaky clean --dry-run

# Targeted cleaning
squeaky clean --types package-manager
squeaky clean --types build-tool --exclude nx

# Full cleanup
squeaky clean --all --force

# Size-aware cleaning
squeaky clean --all --sizes
```

### Safety & Profile Examples

```bash
# View or persist the active cleaning profile
squeaky profile
squeaky profile conservative

# Per-run profile override
squeaky clean --all --profile aggressive

# Explicit tier list (beats --profile)
squeaky clean --all --safety safe,caution

# System-wide app cache discovery only, with manual-tier consent
squeaky clean --include app-caches --allow-manual <category-id>

# Keep the fast dev-only scan (skip system-wide discovery)
squeaky clean --all --exclude app-caches
```

### Automation Examples

```bash
# CI/CD safe cleaning
squeaky clean --types package-manager,build-tool --force --no-color

# Scripting with JSON
SIZES=$(squeaky sizes --json)
echo "Current cache sizes: $SIZES"

# Conditional cleaning
if [ $(squeaky sizes --type package-manager --json | jq '.totalSize') -gt 1000000000 ]; then
  squeaky clean --types package-manager --force
fi
```

### Troubleshooting Examples

```bash
# Diagnose issues
squeaky doctor

# Check specific tools
squeaky list --type package-manager
which npm yarn pnpm

# Permission fixes (macOS/Linux)
sudo chown -R $(whoami) ~/.npm ~/.yarn

# Reset configuration
squeaky config --reset
```

---

## Exit Codes

Squeaky Clean uses standard exit codes:

- `0` - Success
- `1` - General error (permission issues, invalid arguments, etc.)
- `2` - Configuration error
- `130` - Interrupted by user (Ctrl+C)

---

## Configuration File Location

- **macOS**: `~/Library/Preferences/squeaky-clean/config.json`
- **Linux**: `~/.config/squeaky-clean/config.json`
- **Windows**: `%APPDATA%/squeaky-clean/config.json`

Use `squeaky config --path` to see the exact location on your system.

---

## Getting Help

```bash
# General help
squeaky --help

# Command-specific help
squeaky config --help
squeaky clean --help
squeaky list --help

# Check version
squeaky --version

# Diagnose issues
squeaky doctor
```
