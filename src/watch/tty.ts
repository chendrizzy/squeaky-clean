// Approval gate for `watch review` (plan §7 steps 2-3). Answers come only from /dev/tty,
// never stdin/stdout, and review refuses under known pty hosts or agent processes.
// Residual (plan §0): a same-user process that types into the owner's terminal passes, and so does a
// daemonized pty host: `tmux new -d` / `screen -dm` reparent to launchd, then send-keys answers the
// prompts. Not refused by name (the owner may work in tmux); Touch ID / out-of-band code is P5 (Q2).
import * as fs from "fs";
import * as path from "path";
import * as tty from "tty";
import inquirer from "inquirer";
import { run as execRun } from "../ub/exec";

const MAX_ANCESTRY_STEPS = 64;
const PS_TIMEOUT_MS = 5_000;
export const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;

type Questions = Parameters<typeof inquirer.prompt>[0];

export type AncestryResult = { ok: true } | { ok: false; name: string };

export interface AncestryDeps {
  /** first pid to inspect (default: process.ppid) */
  startPid?: number;
  run?: typeof execRun;
}

/**
 * Refused ancestors: pty wrappers by basename, coding agents by any part of the path (native installs
 * run from e.g. `~/.local/share/claude/versions/2.1.0`). `node` itself is allowed (npx, npm).
 */
export function isRefusedAncestor(comm: string): boolean {
  const full = comm.trim().toLowerCase();
  const base = path.basename(full).replace(/^-/, "");
  return (
    base === "script" ||
    base === "expect" ||
    base === "unbuffer" ||
    base.startsWith("python") ||
    full.includes("claude") ||
    full.includes("codex")
  );
}

/** Walk the parent chain with `ps`; any refused ancestor or any `ps` failure refuses. */
export async function checkAncestry(
  deps: AncestryDeps = {},
): Promise<AncestryResult> {
  const run = deps.run ?? execRun;
  let pid = deps.startPid ?? process.ppid;
  for (let step = 0; step < MAX_ANCESTRY_STEPS && pid > 1; step++) {
    let line: string;
    try {
      const r = await run(
        "ps",
        ["-o", "ppid=,comm=", "-p", String(pid)],
        PS_TIMEOUT_MS,
      );
      line = r.code === 0 ? r.stdout.trim() : "";
    } catch {
      line = "";
    }
    const m = /^(\d+)\s+(.+)$/.exec(line);
    if (!m) return { ok: false, name: `an unknown process (ps failed)` };
    const comm = m[2].trim();
    if (isRefusedAncestor(comm)) return { ok: false, name: displayName(comm) };
    // comm is the program file; a node-hosted agent shows as `node`, so check its script too.
    const argv = await readArgs(run, pid);
    if (argv === null)
      return { ok: false, name: `an unknown process (ps failed)` };
    const script = argv.slice(0, 2).find(isRefusedAncestor);
    if (script !== undefined) return { ok: false, name: script };
    pid = Number(m[1]);
  }
  // Fail closed: a walk that never reached pid 1 left ancestors unchecked.
  if (pid > 1)
    return { ok: false, name: "an unknown process (ancestry too deep)" };
  return { ok: true };
}

function displayName(comm: string): string {
  const base = path.basename(comm);
  return isRefusedAncestor(base) ? base : comm;
}

/** argv split on spaces (shortcut: a script path with spaces is cut; argv[0..1] stay checkable). */
async function readArgs(
  run: typeof execRun,
  pid: number,
): Promise<string[] | null> {
  try {
    const r = await run(
      "ps",
      ["-o", "args=", "-p", String(pid)],
      PS_TIMEOUT_MS,
    );
    const s = r.code === 0 ? r.stdout.trim() : "";
    return s ? s.split(/\s+/) : null;
  } catch {
    return null;
  }
}

export class TtyUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      `watch review needs a terminal. Run it yourself in Terminal. (${
        (cause as Error)?.message ?? String(cause)
      })`,
    );
    this.name = "TtyUnavailableError";
  }
}

export class PromptTimeoutError extends Error {
  constructor() {
    super("no answer within 10 minutes; cancelled");
    this.name = "PromptTimeoutError";
  }
}

export type TtyPrompt = <T>(
  questions: Questions,
  timeoutMs?: number,
) => Promise<T>;

export interface TtySession {
  prompt: TtyPrompt;
  /** write a line to the terminal (not stdout) */
  print: (text: string) => void;
  close: () => void;
}

export interface OpenTtyDeps {
  openSync?: (p: string, flags: string) => number;
  closeSync?: (fd: number) => void;
}

/** Open /dev/tty for prompts. Throws TtyUnavailableError; never falls back to stdin. */
export function openTty(deps: OpenTtyDeps = {}): TtySession {
  const openSync = deps.openSync ?? ((p, f) => fs.openSync(p, f));
  const closeSync = deps.closeSync ?? ((fd) => fs.closeSync(fd));
  let inFd: number;
  let outFd: number;
  try {
    inFd = openSync("/dev/tty", "r+");
  } catch (e) {
    throw new TtyUnavailableError(e);
  }
  try {
    outFd = openSync("/dev/tty", "r+");
  } catch (e) {
    closeSync(inFd);
    throw new TtyUnavailableError(e);
  }
  // Separate fds so closing one stream cannot close the other's fd.
  const input = new tty.ReadStream(inFd);
  const output = new tty.WriteStream(outFd);
  const module = inquirer.createPromptModule({ input, output });
  return {
    prompt: <T>(q: Questions, timeoutMs?: number) =>
      promptWithTimeout<T>(module, q, timeoutMs),
    print: (text) => output.write(text + "\n"),
    close: () => {
      input.destroy();
      output.destroy();
    },
  };
}

/** Run one prompt; reject with PromptTimeoutError (and close the prompt UI) after timeoutMs. */
export function promptWithTimeout<T>(
  module: (q: Questions) => Promise<unknown> & {
    ui?: { close?: () => void };
  },
  questions: Questions,
  timeoutMs = PROMPT_TIMEOUT_MS,
): Promise<T> {
  const p = module(questions);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        p.ui?.close?.();
      } catch {
        // UI already closed
      }
      reject(new PromptTimeoutError());
    }, timeoutMs);
  });
  return Promise.race([p as Promise<T>, timeout]).finally(() =>
    clearTimeout(timer),
  );
}
