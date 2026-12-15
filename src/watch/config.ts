import { z } from "zod";

/** Cleaners the watch may count in its estimate (parent plan §4). */
export const WATCH_ALLOWLIST = [
  "app-caches",
  "tmp",
  "go-build",
  "node-gyp",
  "jetbrains",
  "project-artifacts",
  "agent-scratch",
] as const;

/** Code constant: config can never bring these back (parent plan §4). */
export const WATCH_NEVER_INCLUDE = [
  "universal-binary",
  "docker",
  "nix",
  "xcode",
  "brew",
  "homebrew",
  "flutter",
  "vite",
  "nx",
  "turbo",
  "androidstudio",
  "chrome",
  "firefox",
  "vscode",
  "cursor",
  "windsurf",
  "zed",
  "antigravity",
] as const;

const GiB = 1024 ** 3;
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:MM");

const volumeSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().optional(),
    thresholdGiB: z.number().positive().optional(),
    // 3-4 are P5 levels: rejected until they exist
    level: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(1),
    excludeCleaners: z.array(z.string()).default([]),
  })
  .passthrough();

export const diskWatchSchema = z
  .object({
    enabled: z.boolean().default(false),
    notify: z.enum(["banner", "off"]).default("banner"),
    notifier: z.enum(["terminal-notifier", "osascript"]).optional(),
    quietHours: z
      .object({ start: hhmm, end: hhmm })
      .passthrough()
      .nullable()
      .default({ start: "23:00", end: "08:00" }),
    defaults: z
      .object({
        renotifyHours: z.number().positive().default(24),
        rearmMarginPct: z.number().min(0).max(100).default(10),
        /** default defer length, and the cap for a defer without a TTY */
        snoozeHours: z.number().min(1).max(168).default(4),
        /** below this, no plan is queued and the banner says "nothing safe" */
        minUsefulGiB: z.number().min(0.1).max(1000).default(1),
      })
      .passthrough()
      // zod 4 returns a .default() value unparsed: list every key
      .default({
        renotifyHours: 24,
        rearmMarginPct: 10,
        snoozeHours: 4,
        minUsefulGiB: 1,
      }),
    volumes: z.array(volumeSchema).default([]),
  })
  .passthrough();

export type DiskWatchConfig = z.infer<typeof diskWatchSchema>;
export type WatchVolumeConfig = z.infer<typeof volumeSchema>;
export type NotifierBackend = NonNullable<DiskWatchConfig["notifier"]>;

export type ParseResult =
  | { ok: true; config: DiskWatchConfig; warnings: string[] }
  | { ok: false; error: string };

/** Validates the `diskWatch` block (absent = disabled defaults). Unknown excludeCleaners ids warn and are ignored. */
export function parseDiskWatch(raw: unknown): ParseResult {
  const r = diskWatchSchema.safeParse(raw ?? {});
  if (!r.success) {
    const msg = r.error.issues
      .map((i) => `diskWatch.${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return { ok: false, error: msg };
  }
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const v of r.data.volumes) {
    if (seen.has(v.id))
      return { ok: false, error: `diskWatch.volumes: duplicate id ${v.id}` };
    seen.add(v.id);
    for (const c of v.excludeCleaners)
      if (!(WATCH_ALLOWLIST as readonly string[]).includes(c))
        warnings.push(
          `diskWatch volume ${v.label ?? v.id}: unknown cleaner "${c}" in excludeCleaners (ignored)`,
        );
  }
  return { ok: true, config: r.data, warnings };
}

/** Cleaners counted for one drive: ALLOWLIST − NEVER − excludeCleaners. */
export function watchCleanersFor(
  v: Pick<WatchVolumeConfig, "excludeCleaners">,
): string[] {
  const never = WATCH_NEVER_INCLUDE as readonly string[];
  return WATCH_ALLOWLIST.filter(
    (c) => !never.includes(c) && !v.excludeCleaners.includes(c),
  );
}

/** Code default for every drive, internal included: clamp(5% of total, 10, 50) GiB. */
export function defaultThresholdGiB(totalBytes: number): number {
  const pct = Math.round((totalBytes * 0.05) / GiB);
  return Math.min(50, Math.max(10, Number.isFinite(pct) ? pct : 10));
}

export function thresholdBytes(
  v: Pick<WatchVolumeConfig, "thresholdGiB">,
  totalBytes: number,
): number {
  return (v.thresholdGiB ?? defaultThresholdGiB(totalBytes)) * GiB;
}
