#!/usr/bin/env node

// Widen libuv's threadpool (default 4) before any fs work initializes it:
// dozens of cleaners stat/readdir in parallel and would otherwise serialize.
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = "16";
}

import { Command } from "commander";
import { readFileSync } from "fs";
import { join } from "path";
import pc from "picocolors";
import { config } from "./config";
import {
  printHeader,
  printError,
  printable,
  showBootPristine,
} from "./utils/cli";
import { SAFETY_TIER_ORDER, SAFETY_TIER_INFO } from "./safety";
import { isWatchInvocation } from "./watch/argv";

// One line per safety tier: colored label + summary. Shown in --help output
// so users can understand what each tier means before cleaning.
function safetyTierLegend(): string {
  const lines = SAFETY_TIER_ORDER.map((tier) => {
    const info = SAFETY_TIER_INFO[tier];
    const colorFn =
      (pc as unknown as Record<string, (text: string) => string>)[info.color] ??
      ((text: string) => text);
    return `  ${colorFn(info.label.padEnd(14))} ${info.summary}`;
  });
  return `\nSafety Tiers:\n${lines.join("\n")}\n`;
}

const program = new Command();

// Read version from package.json to stay in sync
const packageJson = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf-8"),
);
const packageInfo = {
  name: packageJson.name,
  version: packageJson.version,
  description: packageJson.description,
};

program
  .name(packageInfo.name)
  .description(packageInfo.description)
  .version(packageInfo.version)
  .configureHelp({
    sortSubcommands: true,
  });

// Global options
program
  .option("-v, --verbose", "enable verbose output")
  .option("-q, --quiet", "suppress non-essential output")
  .option("-p", "pristine mode", false)
  .option("--config <path>", "use custom config file")
  .option("--json", "output results in JSON format")
  .option("--no-color", "disable colored output")
  .hook("preAction", (thisCommand) => {
    const options = thisCommand.opts();

    // Load custom config if specified
    if (options.config) {
      try {
        config.loadCustomConfig(options.config);
      } catch (error) {
        printError(`Failed to load config: ${error}`);
        process.exit(1);
      }
    }

    // Session flags are per-invocation: apply them in memory only. Using
    // --json/--verbose/--quiet/--no-color once must not permanently rewrite
    // the user's saved config (a sticky --json would force JSON on every run).
    if (options.verbose) {
      config.setEphemeral({
        output: { ...config.get().output, verbose: true },
      });
    }

    if (options.noColor) {
      config.setEphemeral({
        output: { ...config.get().output, useColors: false },
      });
    }

    if (options.quiet) {
      config.setEphemeral({ output: { ...config.get().output, quiet: true } });
    }

    if (options.json) {
      config.setEphemeral({
        output: { ...config.get().output, format: "json" },
      });
    }
  });

// Clean command - main functionality with granular options
program
  .command("clean")
  .description("clean development caches with granular control")
  .option(
    "-a, --all",
    "clean all configured caches (app thinning runs only via --include universal-binary or `squeaky ub`)",
  )
  .option(
    "-t, --types <types>",
    "comma-separated list of cache types (package-manager,build-tool,browser,ide,system)",
  )
  .option("-e, --exclude <tools>", "comma-separated list of tools to exclude")
  .option(
    "--include <tools>",
    "comma-separated list of tools to include (overrides --all and --exclude; the only way clean runs universal-binary)",
  ) // New option
  .option(
    "-d, --dry-run",
    "show what would be cleaned without actually cleaning",
  )
  .option("-f, --force", "skip confirmation prompts")
  .option("-s, --sizes", "show cache sizes before cleaning")
  .option(
    "--older-than <age>",
    "clean caches older than specified age (e.g., 7d, 2w, 1m)",
  )
  .option("--newer-than <age>", "clean caches newer than specified age")
  .option(
    "--larger-than <size>",
    "clean caches larger than specified size (e.g., 100MB, 1GB)",
  )
  .option("--smaller-than <size>", "clean caches smaller than specified size")
  .option(
    "--use-case <case>",
    "clean specific use cases (development,testing,production,experimental,archived)",
  )
  .option(
    "--priority <level>",
    "clean only specified priority (critical,important,normal,low)",
  )
  .option("--categories <ids>", "clean specific category IDs (comma-separated)")
  .option(
    "--sub-caches <cleaner:category,...>",
    "clean specific sub-caches within a cleaner (e.g., xcode:DerivedData,npm:logs)",
  )
  .option(
    "--profile <name>",
    "cleaning profile to apply (conservative, balanced, aggressive)",
  )
  .option(
    "--safety <tiers>",
    "comma-separated safety tiers to clean (safe,probably-safe,caution,manual); overrides --profile",
  )
  .option(
    "--allow-manual <ids>",
    "comma-separated category IDs consenting to manual-tier cleaning",
  )
  .option(
    "--group-by <hierarchy>",
    "app-caches grouping: a single axis or comma-list hierarchy (e.g. tier,kind,app) or none (expand with -v)",
  )
  .option(
    "--summary",
    "collapse the app-caches breakdown to a one-line summary (overrides expand)",
  )
  .addHelpText(
    "after",
    () =>
      `${safetyTierLegend()}
Profiles:
  conservative   cleans: safe
  balanced       cleans: safe, probably-safe (default)
  aggressive     cleans: safe, probably-safe, caution

Manual-tier categories are never cleaned implicitly; consent per category
with --allow-manual <ids> or confirm interactively.

Examples:
  $ squeaky clean --all --profile conservative
  $ squeaky clean --all --safety safe,caution
  $ squeaky clean --include app-caches --allow-manual app-caches:dot-cache/huggingface
    (find manual-tier category IDs with: squeaky categories)
`,
  )
  .action(async (options) => {
    try {
      // Suppress the human header under --json so machine output is clean.
      if (config.getOutputFormat() !== "json") {
        printHeader("Cache Cleaning");
      }

      // Merge global flags (e.g. -v) so the command sees per-run options like
      // verbose without them being persisted to config.
      const { cleanCommand } = await import("./commands/clean");
      await cleanCommand({ ...program.opts(), ...options });
    } catch (error) {
      printError(
        `Failed to clean caches: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Profile command - show or set the active cleaning profile
program
  .command("profile [name]")
  .description(
    "show or set the active cleaning profile (conservative, balanced, aggressive)",
  )
  .action(async (name?: string) => {
    try {
      const { profileCommand } = await import("./commands/profile");
      await profileCommand(name);
    } catch (error) {
      printError(
        `Failed to manage profile: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// List command - show available caches
program
  .command("list")
  .alias("ls")
  .description("list available caches and their status")
  .option("-s, --sizes", "include cache sizes (slower)")
  .option("-t, --type <type>", "filter by cache type")
  .action(async (options) => {
    try {
      printHeader("Available Caches");

      const { listCommand } = await import("./commands/list");
      await listCommand(options);
    } catch (error) {
      printError(
        `Failed to list caches: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Categories command - show cache categories with granular details
program
  .command("categories")
  .alias("cats")
  .description("show detailed cache categories with usage patterns")
  .option("-t, --tool <tool>", "show categories for specific tool")
  .option("--type <type>", "filter by cache type")
  .option("-v, --verbose", "show detailed information")
  .option(
    "--group-by <hierarchy>",
    "grouping: a single axis or comma-list hierarchy (e.g. tier,kind,app) or none",
  )
  .action(async (options) => {
    try {
      const { categoriesCommand } = await import("./commands/categories");
      await categoriesCommand(options);
    } catch (error) {
      printError(
        `Failed to show categories: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Sizes command - show cache sizes
program
  .command("sizes")
  .description("show cache sizes without clearing")
  .option("-t, --type <type>", "filter by cache type")
  .option("--json", "output as JSON")
  .action(async (options) => {
    try {
      // The global --json captures the flag; read it via the output format.
      const json = options.json || config.getOutputFormat() === "json";
      if (!json) printHeader("Cache Sizes");

      const { sizesCommand } = await import("./commands/sizes");
      await sizesCommand({ ...options, json });
    } catch (error) {
      printError(
        `Failed to get cache sizes: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Config command - manage configuration
const configCmd = program
  .command("config")
  .description("manage configuration settings")
  .option("-l, --list", "list current configuration")
  .option("-r, --reset", "reset to default configuration")
  .option("-p, --path", "show config file path")
  .option("-i, --interactive", "interactive configuration wizard")
  .option("-g, --get <key>", "get a specific configuration value")
  .option("-s, --set <key=value>", "set a specific configuration value")
  .option(
    "-e, --enable <tools...>",
    "enable one or more cache cleaners (space-separated)",
  )
  .option(
    "-d, --disable <tools...>",
    "disable one or more cache cleaners (space-separated)",
  )
  .action(async (options) => {
    try {
      // No need to set default behavior here - let configCommand handle it

      const { configCommand } = await import("./commands/config");
      await configCommand(options);
    } catch (error) {
      printError(
        `Failed to manage config: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Emojis command - manage emoji output
program
  .command("emojis <mode>")
  .description("manage emoji output in the console (on, off, minimal)")
  .action(async (mode) => {
    try {
      const { emojisCommand } = await import("./commands/emojis");
      await emojisCommand(mode);
    } catch (error) {
      printError(
        `Failed to set emoji mode: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Config doctor subcommand - migrate legacy config
configCmd
  .command("doctor")
  .description("migrate legacy configuration to new format")
  .option(
    "-i, --input <path>",
    "input config path (default: ~/.squeaky-clean/config.json)",
  )
  .option(
    "-o, --output <path>",
    "output path for migrated config (default: overwrites input)",
  )
  .option("-d, --dry-run", "show what would be migrated without writing")
  .option("-q, --quiet", "minimal output")
  .action(async (options) => {
    try {
      printHeader("Configuration Migration");
      const { runConfigDoctor } = await import("./commands/configDoctor");
      await runConfigDoctor({
        input: options.input,
        output: options.output,
        dryRun: options.dryRun,
        quiet: options.quiet,
      });
    } catch (error) {
      printError(
        `Failed to migrate config: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Doctor command - diagnose issues and migrate config
program
  .command("doctor")
  .alias("dr")
  .description("diagnose potential issues and migrate legacy config")
  .option("--config", "migrate legacy configuration to new format")
  .option(
    "-i, --input <path>",
    "input config path (default: ~/.squeaky-clean/config.json)",
  )
  .option(
    "-o, --output <path>",
    "output path for migrated config (default: overwrites input)",
  )
  .option("-d, --dry-run", "show what would be migrated without writing")
  .option("-q, --quiet", "minimal output")
  .action(async (options) => {
    try {
      if (options.config || options.input || options.output || options.dryRun) {
        // Config migration mode
        printHeader("Configuration Migration");
        const { runConfigDoctor } = await import("./commands/configDoctor");
        await runConfigDoctor({
          input: options.input,
          output: options.output,
          dryRun: options.dryRun,
          quiet: options.quiet,
        });
      } else {
        // System diagnosis mode
        printHeader("System Diagnosis");
        const { doctorCommand } = await import("./commands/doctor");
        await doctorCommand();
      }
    } catch (error) {
      printError(
        `Failed to run doctor: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Auto command - smart automatic clearing
program
  .command("auto")
  .description("automatically clear caches based on smart detection")
  .option("-s, --safe", "only clear safe caches")
  .option("-a, --aggressive", "include more cache types")
  .option(
    "-d, --dry-run",
    "show what auto would clean without actually cleaning",
  )
  .option("-f, --force", "skip confirmation prompts")
  .addHelpText(
    "after",
    `
Examples:
  $ squeaky auto --dry-run           # See what smart mode would clean
  $ squeaky auto --safe --force      # Clean safe caches without prompting

Recommendations are scored by size/age/safety; "safe" mode (default) only
clears caches verified safe to auto-clean, "aggressive" clears everything
recommended. Prompts for confirmation unless --dry-run or --force is set.
`,
  )
  .action(async (options) => {
    try {
      printHeader("Smart Cache Clearing");

      // Merge global flags (e.g. -v) so the command sees per-run options
      // like verbose without them being persisted to config.
      const { autoCommand } = await import("./commands/auto");
      await autoCommand({ ...program.opts(), ...options });
    } catch (error) {
      printError(
        `Failed to auto-clear: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Universal Binary command - thin Universal Binaries on Apple Silicon
const ub = program
  .command("ub")
  .aliases(["thin", "universal-binaries"])
  .description(
    "thin Universal Binaries on Apple Silicon to remove unused x86_64 code",
  )
  .option("-a, --all", "thin all Universal Binaries without prompting")
  .option(
    "--exclude <ids>",
    "with --all: skip these category ids (comma-separated, e.g. universal-safari)",
  )
  .option("-l, --list", "list Universal Binaries without thinning")
  .option(
    "-d, --dry-run",
    "show what would be thinned without actually thinning",
  )
  .option("-f, --force", "skip confirmation prompts")
  // an unknown word (a mistyped subcommand) must never fall through to thinning
  .allowExcessArguments(false)
  .action(async (options) => {
    try {
      const { ubCommand } = await import("./commands/ub");
      await ubCommand(options);
    } catch (error) {
      printError(
        `Failed to thin binaries: ${printable(error instanceof Error ? error.message : String(error))}`,
      );
      process.exit(1);
    }
  });

// `ub` consumes its own flags wherever they appear, so `ub prune --all --dry-run` hands the
// subcommand {} while `ub` holds {dryRun:true}. Restore/prune have no preview, so refuse rather
// than silently run for real.
function rejectUbFlags(cmd: Command, allowed: string[] = []): void {
  const set = Object.entries(cmd.parent!.opts())
    .filter(([k, v]) => v !== undefined && !allowed.includes(k))
    .map(([k]) => k);
  if (set.length) {
    throw new Error(
      `ub ${cmd.name()} does not take ${set.map((k) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`).join(", ")}`,
    );
  }
}

ub.command("restore <app>")
  .description(
    "put back an app's original binaries from the backup its last thin kept (path to the .app)",
  )
  .action(async (app: string, _opts, cmd: Command) => {
    try {
      rejectUbFlags(cmd);
      const { ubRestoreCommand } = await import("./commands/ub");
      await ubRestoreCommand(app);
    } catch (error) {
      printError(
        `Failed to restore: ${printable(error instanceof Error ? error.message : String(error))}`,
      );
      process.exit(1);
    }
  });

ub.command("prune [app]")
  .description(
    "release backups early: one app's (path to the .app), or every app's with --all",
  )
  .option("-a, --all", "release the backups of every app")
  .action(async (app: string | undefined, _opts, cmd: Command) => {
    try {
      // `ub` owns -a/--all too and consumes it first; read it through the parent chain.
      // (program.enablePositionalOptions() would route it here, but breaks global flags after
      // any subcommand, e.g. the documented `squeaky clean --json`.)
      rejectUbFlags(cmd, ["all"]);
      const { all } = cmd.optsWithGlobals<{ all?: boolean }>();
      const { ubPruneCommand } = await import("./commands/ub");
      await ubPruneCommand(app, { all });
    } catch (error) {
      printError(
        `Failed to prune backups: ${printable(error instanceof Error ? error.message : String(error))}`,
      );
      process.exit(1);
    }
  });

// Disk watch - per-drive minimum free space, notify only. Like `ub`, no positional options:
// subcommands read the global --json through optsWithGlobals and never redeclare it.
const watch = program
  .command("watch")
  .description(
    "watch free space on each drive and notify when one is low (macOS; never cleans)",
  );

type WatchRun = (cmd: Command) => Promise<number>;
function watchAction(what: string, fn: WatchRun) {
  return async (...args: unknown[]) => {
    const cmd = args[args.length - 1] as Command;
    try {
      process.exitCode = await fn(cmd);
    } catch (error) {
      printError(
        `Failed to ${what}: ${printable(error instanceof Error ? error.message : String(error))}`,
      );
      process.exit(1);
    }
  };
}
const collect = (v: string, prev: string[] = []) => [...prev, v];

watch
  .command("setup")
  .description("choose drives and minimums, test the notification, install")
  .option(
    "--drive <drive=GiB>",
    "minimum free for a drive (uuid or name), repeatable",
    collect,
  )
  .option(
    "--level <0|1|2>",
    "0 = watched only, 1 = notify (default 1), 2 = ask first (approve in watch review)",
  )
  .option("--notify <banner|off>", "how to be told")
  .option("--quiet-hours <HH:MM-HH:MM|none>", "hold banners in this window")
  .option(
    "--exclude <drive:cleaner>",
    "leave a cleaner out of a drive's estimate, repeatable",
    collect,
  )
  .option("--yes", "take defaults and flags without prompting")
  .option("--no-install", "save the config only")
  .option("--print-plist", "print the LaunchAgent plist")
  .action(
    watchAction("set up the watch", async (cmd) => {
      const { watchSetupCommand } = await import("./commands/watch");
      return watchSetupCommand(cmd.opts());
    }),
  );

watch
  .command("status")
  .description("drives, minimums, estimates and the agent's health")
  .action(
    watchAction("show watch status", async (cmd) => {
      const { watchStatusCommand } = await import("./commands/watch");
      return watchStatusCommand(cmd.optsWithGlobals());
    }),
  );

watch
  .command("check")
  .description("check free space now (launchd runs it with --background)")
  .option("--background", "the agent's tick: statfs only, never scans")
  .option("--dry-run", "decide and print; write and notify nothing")
  .action(
    watchAction("check drives", async (cmd) => {
      const { watchCheckCommand } = await import("./commands/watch");
      const opts = cmd.optsWithGlobals();
      return watchCheckCommand(
        opts,
        opts.background ? { exit: (c) => process.exit(c) } : {},
      );
    }),
  );

watch
  .command("install")
  .description("install the LaunchAgent (com.squeaky-clean.watch)")
  .option("--print-plist", "print the plist instead of installing")
  .action(
    watchAction("install the watch agent", async (cmd) => {
      const { watchInstallCommand } = await import("./commands/watch");
      return watchInstallCommand(cmd.opts());
    }),
  );

watch
  .command("uninstall")
  .description("remove the LaunchAgent; keeps config and history")
  .option("--purge", "also remove the watch home (state, events, pause)")
  .action(
    watchAction("uninstall the watch agent", async (cmd) => {
      const { watchUninstallCommand } = await import("./commands/watch");
      return watchUninstallCommand(cmd.opts());
    }),
  );

watch
  .command("doctor")
  .description("read-only health check of the watch")
  .action(
    watchAction("run watch doctor", async (cmd) => {
      const { watchDoctorCommand } = await import("./commands/watch");
      return watchDoctorCommand(cmd.optsWithGlobals());
    }),
  );

watch
  .command("pause")
  .description("stop notifications for a while (no --for = until resume)")
  .option("--for <1h|8h|1d|7d>", "how long")
  .action(
    watchAction("pause the watch", async (cmd) => {
      const { watchPauseCommand } = await import("./commands/watch");
      return watchPauseCommand(cmd.opts());
    }),
  );

watch
  .command("resume")
  .description("end a pause")
  .action(
    watchAction("resume the watch", async () => {
      const { watchResumeCommand } = await import("./commands/watch");
      return watchResumeCommand();
    }),
  );

watch
  .command("review [planId]")
  .description(
    "review a drive's plan and approve deletes (your own terminal only)",
  )
  .option(
    "--dry-run",
    "show and confirm, then print what would go; write nothing",
  )
  .action(
    watchAction("review the plan", async (cmd) => {
      const { watchReviewCommand } = await import("./commands/watch");
      return watchReviewCommand(cmd.args[0], cmd.opts());
    }),
  );

watch
  .command("defer <planId>")
  .description("hold a plan's banner (capped at snoozeHours, 2 in a row)")
  .option("--for <1h|4h|1d|7d>", "how long (default: snoozeHours)")
  .action(
    watchAction("defer the plan", async (cmd) => {
      const { watchDeferCommand } = await import("./commands/watch");
      return watchDeferCommand(cmd.args[0], cmd.opts());
    }),
  );

// Agent-facing: report and queue a plan; never approves or deletes. Exit 0 enough, 2 pending, 3 not now.
program
  .command("free")
  .description(
    "ask for free space on a level-2 drive: reports and queues a plan for the owner to review (macOS)",
  )
  .requiredOption("--need <size>", "space needed, e.g. 20GiB")
  .option(
    "--volume <path>",
    "a path on the drive (default: the current folder)",
  )
  .option("--timeout <s>", "give up after this many seconds (default 90)")
  .action(async (_opts: unknown, cmd: Command) => {
    let code = 1;
    try {
      const { freeCommand } = await import("./commands/free");
      code = await freeCommand(cmd.optsWithGlobals());
    } catch (error) {
      printError(
        `Failed to check free space: ${printable(error instanceof Error ? error.message : String(error))}`,
      );
    }
    // a timed-out scan must not keep the process alive
    process.exit(code);
  });

// Interactive command - guided cache cleaning
program
  .command("interactive")
  .alias("i")
  .description("interactively select and clean caches with guided prompts")
  .option("-v, --verbose", "enable verbose output")
  .action(async (options) => {
    try {
      const { interactiveCommand } = await import("./commands/interactive");
      await interactiveCommand.parseAsync([
        "node",
        "squeaky",
        "interactive",
        ...(options.verbose ? ["--verbose"] : []),
      ]);
    } catch (error) {
      printError(
        `Failed to run interactive mode: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Update command - check for and install updates
program
  .command("update")
  .description("check for and install updates")
  .option("-c, --check", "only check for updates without installing")
  .option(
    "--auto-on, --enable-auto, --enable-auto-update",
    "enable automatic update checks",
  )
  .option(
    "--auto-off, --disable-auto, --disable-auto-update",
    "disable automatic update checks",
  )
  .action(async (options) => {
    try {
      const { updateCommand } = await import("./commands/update");
      await updateCommand({
        check: options.check,
        enableAutoUpdate:
          options.autoOn ?? options.enableAuto ?? options.enableAutoUpdate,
        disableAutoUpdate:
          options.autoOff ?? options.disableAuto ?? options.disableAutoUpdate,
      });
    } catch (error) {
      printError(
        `Failed to check for updates: ${error instanceof Error ? error.message : error}`,
      );
      process.exit(1);
    }
  });

// Help improvements
program.addHelpText(
  "after",
  `
Examples:
  $ squeaky clean --all              # Clean all configured caches
  $ squeaky clean -t package-manager # Clean only package manager caches
  $ squeaky clean --exclude chrome   # Clean all except Chrome cache
  $ squeaky list --sizes             # Show all caches with sizes
  $ squeaky config --interactive     # Configure cache preferences
  $ squeaky config --enable xcode chrome universal-binary # Enable multiple cleaners
  $ squeaky auto --dry-run           # Preview smart automatic cleaning first
  $ squeaky auto --safe              # Smart automatic cleaning (safe mode)
  $ squeaky ub --list                # List Universal Binaries (Apple Silicon)
  $ squeaky ub                       # Interactive binary thinning
  $ squeaky watch setup              # Notify when a drive runs low (macOS)
  $ squeaky watch status             # Free space, minimums and estimates
  $ squeaky watch review             # Approve a drive's plan (level 2, your terminal)
  $ squeaky free --need 20GiB        # Agents: ask for space (exit 0/2/3)
  $ squeaky update                   # Check for and install updates
  $ squeaky update --check           # Only check for updates
  $ squeaky update --auto-on          # Re-enable background update checks
  $ squeaky-clean clean -a           # Using the full name

Cache Types:
  package-manager    npm, yarn, pnpm, bun caches
  build-tool         webpack, vite, nx, turbo, gradle, maven caches  
  browser            Chrome, Firefox development caches
  ide                VS Code, WebStorm, Xcode caches
  system             Docker images/containers, temp files, logs
  
Configuration:
  Config stored at: ~/.config/squeaky-clean/config.json
  Use 'squeaky config' to customize preferences
  Use 'squeaky profile' to view or set the active cleaning profile

✨ Make your development environment squeaky clean! ✨
`,
);

// Safety tier legend so `squeaky --help` teaches the safety model.
program.addHelpText("after", () => safetyTierLegend());

// Error handling
program.configureOutput({
  writeErr: (str) => printError(str),
});

// Background update check (non-blocking)
async function runBackgroundUpdateCheck(): Promise<void> {
  try {
    const { backgroundUpdateCheck } = await import("./commands/update");
    // Run in background without blocking CLI
    backgroundUpdateCheck().catch(() => {
      // Silently ignore errors
    });
  } catch {
    // Silently ignore import errors
  }
}

// potentially show pristine boot
(async () => {
  // Check if pristine flag is present
  const hasPristineFlag = process.argv.includes("-p");

  // Run background update check (non-blocking); never for `watch`, which launchd runs every 5 min
  if (!isWatchInvocation(process.argv)) runBackgroundUpdateCheck();

  // if no command, pristine then help
  if (
    !process.argv.slice(2).length ||
    (process.argv.slice(2).length === 1 && hasPristineFlag)
  ) {
    await showBootPristine(hasPristineFlag);
    program.outputHelp();
  } else if (hasPristineFlag) {
    // always pristine if flag is present
    await showBootPristine(true);
    program.parse();
  } else {
    program.parse();
  }
})();
