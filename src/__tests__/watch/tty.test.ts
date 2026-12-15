import { describe, expect, it } from "vitest";
import {
  checkAncestry,
  isRefusedAncestor,
  openTty,
  PromptTimeoutError,
  promptWithTimeout,
  TtyUnavailableError,
} from "../../watch/tty";

/** Fake `ps`: pid → "ppid comm" line; missing pid → non-zero exit. */
function fakePs(table: Record<number, string>) {
  const calls: number[] = [];
  const run = async (_cmd: string, args: string[]) => {
    const pid = Number(args[args.length - 1]);
    calls.push(pid);
    const line = table[pid];
    return line === undefined
      ? { stdout: "", stderr: "no such process", code: 1 }
      : { stdout: ` ${line}\n`, stderr: "", code: 0 };
  };
  return { run, calls };
}

describe("checkAncestry", () => {
  it("allows a plain shell chain, node included", async () => {
    const { run } = fakePs({
      50: "40 node",
      40: "30 -zsh",
      30: "20 /usr/bin/login",
      20: "1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
    });
    expect(await checkAncestry({ startPid: 50, run })).toEqual({ ok: true });
  });

  it.each([
    ["script", "/usr/bin/script"],
    ["expect", "expect"],
    ["unbuffer", "/opt/homebrew/bin/unbuffer"],
    ["python3.12", "/usr/bin/python3.12"],
    ["claude", "/Users/x/.local/bin/claude"],
    ["codex", "codex-cli"],
  ])("refuses an ancestor %s", async (_label, comm) => {
    const { run } = fakePs({ 50: "40 node", 40: `30 ${comm}`, 30: "1 -zsh" });
    const r = await checkAncestry({ startPid: 50, run });
    expect(r.ok).toBe(false);
  });

  it("refuses when ps fails", async () => {
    const { run } = fakePs({ 50: "40 node" });
    expect((await checkAncestry({ startPid: 50, run })).ok).toBe(false);
  });

  it("refuses when ps throws", async () => {
    const run = async () => {
      throw new Error("spawn ENOENT");
    };
    expect((await checkAncestry({ startPid: 50, run })).ok).toBe(false);
  });

  it("stops after 64 steps on a cycle", async () => {
    const { run, calls } = fakePs({ 50: "50 zsh" });
    expect(await checkAncestry({ startPid: 50, run })).toEqual({ ok: true });
    expect(calls.length).toBe(64);
  });

  it("name check is case-insensitive and allows node/npm", () => {
    expect(isRefusedAncestor("Claude")).toBe(true);
    expect(isRefusedAncestor("node")).toBe(false);
    expect(isRefusedAncestor("npm")).toBe(false);
  });
});

describe("openTty", () => {
  it("throws TtyUnavailableError and never falls back to stdin", () => {
    const openSync = () => {
      throw Object.assign(new Error("ENXIO"), { code: "ENXIO" });
    };
    expect(() => openTty({ openSync })).toThrow(TtyUnavailableError);
  });
});

describe("promptWithTimeout", () => {
  it("rejects with PromptTimeoutError and closes the UI", async () => {
    let closed = false;
    const module = () =>
      Object.assign(new Promise(() => undefined), {
        ui: { close: () => (closed = true) },
      });
    await expect(promptWithTimeout(module, [], 5)).rejects.toBeInstanceOf(
      PromptTimeoutError,
    );
    expect(closed).toBe(true);
  });

  it("returns the answer before the timeout", async () => {
    const module = () => Promise.resolve({ ok: true });
    expect(await promptWithTimeout(module, [], 1000)).toEqual({ ok: true });
  });
});
