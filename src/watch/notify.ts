import * as fs from "fs";
import { run as realRun } from "../ub/exec";
import type { NotifierBackend } from "./config";

export const NOTIFY_TITLE = "squeaky-clean";
export const GROUP_PREFIX = "com.squeaky-clean.watch";
const TIMEOUT_MS = 10_000;
const TN_PATHS = [
  "/opt/homebrew/bin/terminal-notifier",
  "/usr/local/bin/terminal-notifier",
];

export interface Notice {
  group: string;
  title: string;
  message: string;
}

export interface NotifyDeps {
  run: typeof realRun;
  exists(p: string): Promise<boolean>;
}

export const defaultNotifyDeps: NotifyDeps = {
  // a test must never post a real banner
  run: (cmd, args, ms, opts) => {
    if (process.env.VITEST)
      throw new Error(`refusing to run ${cmd} under VITEST`);
    return realRun(cmd, args, ms, opts);
  },
  exists: (p) =>
    fs.promises.access(p, fs.constants.X_OK).then(
      () => true,
      () => false,
    ),
};

/** Printable characters only, at most 40. */
export function sanitizeName(s: string): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "").trim();
  return t.length > 40 ? t.slice(0, 39) + "…" : t;
}

export const groupFor = (id: string) =>
  `${GROUP_PREFIX}.${id.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "x"}`;

export async function terminalNotifierPath(
  deps: NotifyDeps = defaultNotifyDeps,
): Promise<string | null> {
  for (const p of TN_PATHS) if (await deps.exists(p)) return p;
  return null;
}

export async function notifierAvailable(
  backend: NotifierBackend,
  deps: NotifyDeps = defaultNotifyDeps,
): Promise<boolean> {
  return backend === "osascript"
    ? deps.exists("/usr/bin/osascript")
    : (await terminalNotifierPath(deps)) !== null;
}

/** Argv for one backend. The text is always an argv item, never script source. */
export async function notifierArgv(
  n: Notice,
  backend: NotifierBackend,
  deps: NotifyDeps = defaultNotifyDeps,
): Promise<[string, string[]] | null> {
  if (backend === "osascript")
    return [
      "/usr/bin/osascript",
      [
        "-e",
        "on run argv",
        "-e",
        `display notification (item 1 of argv) with title "${NOTIFY_TITLE}"`,
        "-e",
        "end run",
        "--",
        n.message,
      ],
    ];
  const tn = await terminalNotifierPath(deps);
  // no -execute, no -timeout, no actions
  return tn
    ? [tn, ["-title", n.title, "-message", n.message, "-group", n.group]]
    : null;
}

/**
 * Posts with exactly the given backend; never falls back to another (no unattended "allow notifications"
 * prompt). Shared with UB Plan 5.
 */
export async function postNotification(
  n: Notice,
  backend: NotifierBackend,
  deps: NotifyDeps = defaultNotifyDeps,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const argv = await notifierArgv(n, backend, deps);
    if (!argv) return { ok: false, error: `${backend} not found` };
    const r = await deps.run(argv[0], argv[1], TIMEOUT_MS);
    return r.code === 0
      ? { ok: true }
      : { ok: false, error: `${backend} exited ${r.code}: ${r.stderr.trim()}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Setup's "Did you see it?" banner. */
export function sendTestBanner(
  backend: NotifierBackend,
  deps: NotifyDeps = defaultNotifyDeps,
) {
  return postNotification(
    {
      group: `${GROUP_PREFIX}.test`,
      title: NOTIFY_TITLE,
      message: "Test notification from squeaky watch setup.",
    },
    backend,
    deps,
  );
}
