// Approval gate for `watch review` (plan §7 steps 2-3). Answers come only from /dev/tty,
// never stdin/stdout, and review refuses under known pty hosts or agent processes.
// Residual (plan §0): a same-user process that types into the owner's terminal passes.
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

/** Refused ancestor names: pty wrappers and coding agents. `node` is allowed (npx, npm). */
export function isRefusedAncestor(comm: string): boolean {
  const base = path.basename(comm.trim()).replace(/^-/, "").toLowerCase();
  return (
    base === "script" ||
    base === "expect" ||
    base === "unbuffer" ||
    base.startsWith("python") ||
    base.includes("claude") ||
    base.includes("codex")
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
    const comm = m[2];
    if (isRefusedAncestor(comm))
      return { ok: false, name: path.basename(comm) };
    pid = Number(m[1]);
  }
  return { ok: true };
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
}

/** Open /dev/tty for prompts. Throws TtyUnavailableError; never falls back to stdin. */
export function openTty(deps: OpenTtyDeps = {}): TtySession {
  const openSync = deps.openSync ?? ((p, f) => fs.openSync(p, f));
  let inFd: number;
  let outFd: number;
  try {
    inFd = openSync("/dev/tty", "r+");
    outFd = openSync("/dev/tty", "r+");
  } catch (e) {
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
