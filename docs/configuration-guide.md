# Configuration Guide

Complete guide to configuring Squeaky Clean for your development environment.

## Table of Contents

- [Quick Start](#quick-start)
- [Interactive Configuration Wizard](#interactive-configuration-wizard)
- [Command-Line Configuration](#command-line-configuration)
- [Disk Watch (`diskWatch`)](#disk-watch-diskwatch)
- [Cleaning Profiles & Safety Tiers](#cleaning-profiles--safety-tiers)
- [Configuration File Reference](#configuration-file-reference)
- [Best Practices](#best-practices)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

The fastest way to get started with Squeaky Clean is using the interactive configuration wizard:

```bash
# Launch the interactive wizard
squeaky config --interactive
```

This will guide you through all configuration options step-by-step.

The same configuration file and active cleaning profile are used by the terminal CLI, guided terminal prompts, and the macOS Raycast extension. See [Raycast Extension & Platform Notes](raycast-extension.md) for the Raycast surface.

---

## Interactive Configuration Wizard

### Overview

The interactive wizard provides a user-friendly way to configure Squeaky Clean without needing to remember command-line options or edit configuration files manually.

### Starting the Wizard

```bash
squeaky config --interactive
# or
squeaky config -i
```

### Step-by-Step Walkthrough

#### Step 1: 📝 Output Preferences

Configure how Squeaky Clean displays information:

**Verbose Output**

- **Enabled**: Shows detailed information about operations, file paths, and debugging info
- **Disabled**: Shows only essential information
- **Recommended**: Enabled for first-time users, disabled for regular use

**Colored Output**

- **Enabled**: Uses colors and emojis for better readability
- **Disabled**: Plain text output (useful for CI/CD, logging, or terminals without color support)
- **Recommended**: Enabled for interactive use

```
📝 Step 1: Output Preferences
? Enable verbose output (shows detailed information)? Yes
? Enable colored output (recommended for terminals that support colors)? Yes
```

#### Step 2: 🔒 Safety Settings

Configure safety and confirmation behavior:

**Require Confirmation**

- **Yes**: Asks for confirmation before cleaning caches (recommended)
- **No**: Proceeds with cleaning without asking (use with caution)
- **Recommended**: Yes, especially when first learning the tool

```
🔒 Step 2: Safety Preferences
? Require confirmation before cleaning caches (recommended for safety)? Yes
```

#### Step 3: 🔧 Tool Configuration

This is the most important step - configure which cache cleaners should be enabled.

Tools are organized by categories for easier management:

##### 📦 Package Manager Tools

- **npm** - NPM package manager cache and temporary files
- **yarn** - Yarn package manager caches and global store
- **pnpm** - PNPM package manager store and caches
- **bun** - Bun runtime and package manager caches
- **pip** - Python pip package manager caches and temporary files

**Recommendation**: Enable the package managers you actually use.

##### 🔨 Build Tool Tools

- **webpack** - Webpack build caches and temporary files
- **vite** - Vite build tool caches and temporary files
- **nx** - NX monorepo build tool caches
- **turbo** - Turborepo build system caches
- **flutter** - Flutter SDK caches, pub cache, and project build artifacts
- **gradle** - Gradle build cache, daemon logs, wrapper distributions

**Recommendation**: Enable build tools you use regularly. These are generally safe to clean.

##### 💻 IDE Tools

- **vscode** - VS Code extensions cache, workspace storage, logs
- **xcode** - Xcode cache, derived data, archives, simulators, device support files
- **androidstudio** - Android Studio IDE caches, build files, Gradle integration
- **jetbrains** - JetBrains IDEs (WebStorm, IntelliJ, PhpStorm, etc.) caches and logs

**Recommendation**: Enable IDEs you use. Xcode can save significant space (2-15 GB).

##### 🌐 Browser Tools

- **chrome** - Chrome DevTools cache, service worker cache, development storage
- **firefox** - Firefox cache, temporary files, developer profile data

**Recommendation**: Be cautious with browser cleaners as they may affect your browsing experience.

##### ⚙️ System Tools

- **docker** - Docker images, containers, volumes, networks, build cache

**Recommendation**: Only enable if you understand Docker and are comfortable managing containers.

#### Step 4: 📋 Review & Apply

The wizard shows a summary of your configuration before applying:

```
📋 Step 4: Review Configuration

Your new configuration will be:
  📁 Verbose output: enabled
  📁 Colored output: enabled
  📁 Require confirmation: yes

🔧 Enabled tools:
     ✓ npm
     ✓ yarn
     ✓ webpack
     ✓ vscode
     ✓ xcode

🔧 Disabled tools:
     ✗ chrome
     ✗ docker
     ✗ jetbrains

? Apply this configuration? Yes
```

Select "Yes" to save your configuration, or "No" to cancel without making changes.

---

## Command-Line Configuration

For quick changes or automation, use the command-line configuration options:

### Show Current Configuration

```bash
squeaky config
```

### Quick Settings Changes

```bash
# Enable/disable verbose output
squeaky config --set verbose=true
squeaky config --set verbose=false

# Enable/disable colors
squeaky config --set colors=true
squeaky config --set colors=false
```

### Tool Management

```bash
# Enable specific tools (space-separated)
squeaky config --enable npm docker vscode

# Disable specific tools
squeaky config --disable chrome jetbrains
```

### Update Checks

```bash
# Disable background update checks
squeaky update --disable-auto

# Re-enable background checks (every 24h by default)
squeaky update --auto-on

# Check without installing
squeaky update --check
```

### Get Specific Values

```bash
# Check if verbose is enabled
squeaky config --get verbose

# Check color setting
squeaky config --get colors
```

### Bulk Operations

```bash
# Enable all package managers in one command
squeaky config --enable npm yarn pnpm

# Or mix tool types together
squeaky config --enable npm yarn pnpm webpack vite
```

---

## App-Caches Display & Exclusions

The system-wide `app-caches` cleaner discovers application caches across your whole system. Configure how its breakdown is shown and which apps to skip under `toolSettings.app-caches` — set these in the wizard's **App Caches** step or by editing `config.json`:

```jsonc
{
  "toolSettings": {
    "app-caches": {
      "display": {
        "expand": false, // false = one-line summary (default); true = full tree; --summary forces summary
        "groupBy": ["tier", "kind", "app"], // ordered hierarchy; [] = flat
        "topN": 5, // apps shown inline in the collapsed summary
      },
      "exclude": ["com.apple.*", "spotify"],
    },
  },
}
```

- **`groupBy`** — an ordered **hierarchy** that nests one level per axis (default `["tier","kind","app"]` → tier, then kind, then app, then individual caches). Axes: `tier` (safety), `kind` (Cache/Code Cache/containers/…), `app` (per-app). An empty array `[]` is a flat list. Override for one run with `--group-by tier,kind,app` (a comma-list), a single axis, or `none`. In `config -i`, sequential prompts let you assign the order one level at a time.
- **`expand`** — **defaults to `false`** (a one-line summary; `-v` expands per run). Set `true` to always show the full tree; `clean --summary` forces the collapsed view. Expansion follows `-v`/`expand`/`--summary` only — a global `verbose: true` setting (for diagnostics) does not force-expand.
- **`exclude`** — app-key glob patterns. Matching apps are dropped during discovery (before sizing), so they never appear in any view and are never cleaned. App keys are normalized and OS-neutral (the same `com.spotify.client` whether found under macOS Containers or Linux Flatpak), so one pattern works everywhere. Plain strings match whole words of the app key or app name (split on `.`, `-`, `_`, space), case-insensitively: `spotify` excludes `com.spotify.client`, and `dia` excludes Dia but not `media-tool` or `Arcadia`; use `*spo*` for a partial-word match; `*`/`?` are globs. Find app keys with `squeaky categories --tool app-caches`, or use the **App Caches** step's live picker in `config -i` to scan and check/uncheck apps.

> Exclusions are independent of the manual-consent gate: excluding an app removes it entirely, but it never relaxes protection on anything that is kept.

### Project and agent-scratch cleaners (opt in with roots)

Two cleaners are inert until you give them folders in `config.json`; with no `roots` they offer nothing, and `squeaky sizes --json` shows them as not installed.

```json
"toolSettings": {
  "project-artifacts": { "roots": ["~/code"], "exclude": ["~/code/keep-me"] },
  "agent-scratch": { "roots": ["/Volumes/BOLT/tmp"], "activeNames": ["my-live-agent"], "trashDays": 2 }
}
```

- **`project-artifacts.roots`** - project folders to scan for `target`, `node_modules`, `.venv`, `.next` and `.turbo` (only beside their manifest or lockfile). An artifact is deleted only when git ignores it and does not track it, no process has the repo as its cwd or maps a binary from it, and its project has been idle (no edited source file, anywhere in the project) for the tier's number of days. Outside a git repo nothing is deleted. A symlinked root is followed once, at the root.
- **`agent-scratch.roots`** - folders whose idle children (14 days) are moved to `<volume>/.squeaky-trash/<date>`; a second approval purges the trash after `trashDays` (1-2, default 2). `activeNames` are never moved. Setting any root also lets `clean` delete per-session files older than 14 days in `~/.claude/{shell-snapshots,debug,session-env,paste-cache}`.

---

## Disk Watch (`diskWatch`)

`squeaky watch setup` writes this block; you can also edit it by hand (macOS only; see `squeaky watch` in the [CLI reference](cli-reference.md#squeaky-watch)). The watch only notifies; it never cleans.

```json
"diskWatch": {
  "enabled": true,
  "notify": "banner",
  "notifier": "osascript",
  "quietHours": { "start": "23:00", "end": "08:00" },
  "defaults": { "renotifyHours": 24, "rearmMarginPct": 10 },
  "volumes": [
    { "id": "<VolumeUUID>", "label": "Macintosh HD", "thresholdGiB": 15, "level": 1, "excludeCleaners": [] }
  ]
}
```

- **`enabled`** - `false` stops every check (setup sets `true`; `uninstall` sets `false`).
- **`notify`** - `banner` or `off` (`off` keeps state for `status` but posts nothing).
- **`notifier`** - `terminal-notifier` or `osascript`, chosen in setup after you saw the test banner. The agent uses only this one and never falls back to another app.
- **`quietHours`** - banners due in this window wait until it ends; `null` for none.
- **`defaults.renotifyHours`** - hours between banners for a drive that stays low (default 24).
- **`defaults.rearmMarginPct`** - a low drive counts as ok again only this far above its minimum (default 10).
- **`volumes[].id`** - the drive's `VolumeUUID` (from `diskutil info`), so renaming a drive or changing its mount path is safe.
- **`volumes[].thresholdGiB`** - minimum free space; without it, 5 % of the drive's size, between 10 and 50 GiB.
- **`volumes[].level`** - `0` watched only, `1` notify. Higher levels are rejected.
- **`volumes[].excludeCleaners`** - cleaners left out of the drive's estimate. The estimate counts only these cleaners, and only their `safe` and `probably-safe` bytes on that drive: `app-caches`, `tmp`, `go-build`, `node-gyp`, `jetbrains`, `project-artifacts`, `agent-scratch`. Project roots are the `toolSettings` roots above.

An invalid block makes every `watch` command refuse to act; the agent then posts "config invalid, run squeaky watch doctor" at most once a day. Unknown keys are kept.

---

## Cleaning Profiles & Safety Tiers

Every cache category is classified into a safety tier (`safe`, `probably-safe`, `caution`, `manual`), and the active cleaning profile decides which tiers `squeaky clean` is allowed to touch.

### Setting and Persisting a Profile

```bash
# Show the active profile and all available profiles
squeaky profile

# Persist a profile for all future runs
squeaky profile conservative
squeaky profile balanced
squeaky profile aggressive
```

Persisting a profile writes the `activeProfile` key to your configuration file:

```json
{
  "activeProfile": "conservative"
}
```

| Profile              | Tiers cleaned                |
| -------------------- | ---------------------------- |
| `conservative`       | safe                         |
| `balanced` (default) | safe, probably-safe          |
| `aggressive`         | safe, probably-safe, caution |

### How Profiles Interact with Configuration

The safety tiers for a `clean` run are resolved with this precedence (highest first):

1. `squeaky clean --safety <tiers>` - explicit tier list, overrides everything
2. `squeaky clean --profile <name>` - per-run profile
3. `activeProfile` in your configuration file (set via `squeaky profile <name>`)
4. The built-in default profile (`balanced`)

The `manual` tier belongs to no profile. Manual-tier categories always require explicit per-category consent—interactively when prompted, or via `squeaky clean --allow-manual <ids>`. The `--force` flag does not bypass this consent gate.

### System-Wide App Cache Discovery (`app-caches`)

The `app-caches` cleaner scans system-wide cache locations (e.g. `~/Library/Caches`, Electron app caches, `~/Library/Logs`, `~/.cache`) and classifies every discovered cache through the safety-tier rules. It is **enabled by default** via the `tools["app-caches"]` toggle in your configuration:

```json
{
  "tools": {
    "app-caches": true
  }
}
```

The full-system scan is heavier than the dev-only scan. To disable it:

```bash
# Disable persistently
squeaky config --disable app-caches

# Re-enable later
squeaky config --enable app-caches

# Or just skip it for one run
squeaky clean --all --exclude app-caches
```

---

## Configuration File Reference

### Location

The configuration file is stored in:

- **macOS**: `~/Library/Preferences/squeaky-clean/config.json`
- **Linux**: `~/.config/squeaky-clean/config.json`
- **Windows**: `%APPDATA%/squeaky-clean/config.json`

Check the exact location on your system:

```bash
squeaky config --path
```

### File Structure

```json
{
  "activeProfile": "balanced",
  "tools": {
    "npm": true,
    "yarn": true,
    "pnpm": true,
    "bun": true,
    "pip": true,
    "cargo": true,
    "poetry": true,
    "pipenv": true,
    "webpack": true,
    "vite": true,
    "nx": true,
    "turbo": true,
    "flutter": true,
    "gradle": true,
    "vscode": true,
    "xcode": true,
    "androidstudio": true,
    "jetbrains": true,
    "chrome": true,
    "firefox": true,
    "docker": true,
    "app-caches": true,
    "tmp": true
  },
  "toolSettings": {
    "app-caches": {
      "display": {
        "expand": false,
        "groupBy": ["tier", "kind", "app"],
        "topN": 5
      },
      "exclude": []
    }
  },
  "safety": {
    "requireConfirmation": true,
    "dryRunDefault": false,
    "backupBeforeClearing": false,
    "excludeSystemCritical": true
  },
  "output": {
    "verbose": false,
    "showSizes": true,
    "useColors": true,
    "emojis": "on"
  }
}
```

### Manual Editing

You can manually edit the configuration file, but it's recommended to use the CLI commands or interactive wizard to avoid syntax errors.

After manual editing, validate your configuration:

```bash
squeaky config
```

---

## Best Practices

### Configuration Strategy

#### For New Users

1. Start with the interactive wizard: `squeaky config -i`
2. Enable only tools you recognize and use
3. Keep confirmation enabled (`requireConfirmation: true`)
4. Enable verbose output initially to understand what's happening

#### For Regular Use

1. Disable verbose output for cleaner interface
2. Enable only tools you use regularly
3. Consider enabling size reporting for awareness
4. Set up automation for common tasks

#### For CI/CD Environments

1. Disable colors: `squeaky config --set colors=false`
2. Disable confirmation for automation
3. Use specific tool targeting: `--types package-manager,build-tool`
4. Consider using `--force` flag in scripts

### Tool Selection Guidelines

#### Always Safe to Enable

- **Package Managers**: npm, yarn, pnpm, bun, pip
- **Build Tools**: webpack, vite, nx, turbo, gradle, flutter
- **VS Code**: Generally safe and can reclaim significant space

#### Use with Caution

- **Browser tools**: May affect browsing experience
- **JetBrains IDEs**: May remove useful caches
- **Docker**: Can remove containers and images you might need
- **App Caches** (`app-caches`): Discovered caches are tier-gated per category; review `caution`/`manual` items before cleaning, and disable it entirely if you prefer the fast dev-only scan

#### Environment-Specific

- **Xcode**: Only enable on macOS development machines
- **Android Studio**: Only enable if you do Android development
- **Flutter**: Only enable if you do Flutter development

### Performance Considerations

#### Size Reporting

- Enable `--sizes` flag when you want detailed information
- Disable for faster operations in automation
- Use `squeaky sizes` for size-only reporting

#### Automation

```bash
# Fast daily cleanup
squeaky clean --types package-manager,build-tool --force

# Weekly detailed cleanup
squeaky clean --all --sizes

# Monthly comprehensive review
squeaky list --sizes
```

---

## Troubleshooting

### Common Configuration Issues

#### Configuration Not Applied

```bash
# Check if changes were saved
squeaky config

# Reset if needed
squeaky config --reset
```

#### Tool Not Working

```bash
# Check tool availability
squeaky doctor

# Verify tool is enabled
squeaky config --get tools.npm
squeaky config --enable npm
```

#### Permission Issues

```bash
# Check configuration file permissions
squeaky config --path
ls -la $(squeaky config --path)

# Fix permissions (macOS/Linux)
chmod 644 $(squeaky config --path)
```

### Configuration Migration

#### From v1.x to v2.0

No migration needed - configuration files are compatible.

#### Backup Configuration

```bash
# Find config location
CONFIG_PATH=$(squeaky config --path)

# Backup configuration
cp \"$CONFIG_PATH\" \"$CONFIG_PATH.backup\"

# Restore if needed
cp \"$CONFIG_PATH.backup\" \"$CONFIG_PATH\"
```

### Reset Configuration

If configuration becomes corrupted or you want to start fresh:

```bash
# Reset to defaults
squeaky config --reset

# Run interactive setup again
squeaky config --interactive
```

### Validation

Validate your configuration:

```bash
# Check configuration file
squeaky config

# Test specific tools
squeaky list --type package-manager

# Run diagnostic
squeaky doctor
```

---

## Advanced Configuration

### Environment Variables

Core cleaning behavior is controlled by CLI flags and the config file, not environment variables. Current environment variables are limited to developer diagnostics and presentation:

```bash
# Disable or enable fun console styling
SQUEAKY_FUN_MODE=0 squeaky clean
SQUEAKY_FUN_MODE=1 squeaky clean

# Print app-cache discovery timing details for profiling
SQUEAKY_PROFILE=1 squeaky categories --tool app-caches
```

### Custom Cache Paths

For non-standard installations, add custom paths (future feature):

```json
{
  "customPaths": ["/custom/path/to/npm-cache", "/another/custom/cache/location"]
}
```

### Configuration Profiles

> **Note:** This is about maintaining separate configuration _files_ per environment. It is unrelated to [cleaning profiles](#cleaning-profiles--safety-tiers) (`conservative`/`balanced`/`aggressive`), which are set with `squeaky profile <name>`.

For different environments, maintain separate config files:

```bash
# Development profile
cp $(squeaky config --path) ~/.squeaky-dev.json

# Production profile
cp $(squeaky config --path) ~/.squeaky-prod.json

# Switch profiles (manual process)
cp ~/.squeaky-dev.json $(squeaky config --path)
```

---

## Getting Help

```bash
# Configuration help
squeaky config --help

# List all options
squeaky config --list

# Interactive setup
squeaky config --interactive

# Diagnose issues
squeaky doctor
```
