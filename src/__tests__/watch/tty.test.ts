import { describe, expect, it } from "vitest";
import {
  checkAncestry,
  isRefusedAncestor,
  openTty,
  PromptTimeoutError,
  promptWithTimeout,
  TtyUnavailableError,
} from "../../watch/tty";

/**
 * Fake `ps`: pid → "ppid comm" line; missing pid → non-zero exit.
 * `args=` returns `argv[pid]`, else the comm.
 */
function fakePs(
  table: Record<number, string>,
  argv: Record<number, string> = {},
) {
  const calls: number[] = [];
  const run = async (_cmd: string, args: string[]) => {
    const pid = Number(args[args.length - 1]);
    const line = table[pid];
    if (line === undefined)
      return { stdout: "", stderr: "no such process", code: 1 };
    if (args[1] === "args=") {
      const a = argv[pid] ?? line.replace(/^\d+\s+/, "");
      return { stdout: `${a}\n`, stderr: "", code: 0 };
    }
    calls.push(pid);
    return { stdout: ` ${line}\n`, stderr: "", code: 0 };
  };
  return { run, calls };
}

describe("checkAncestry under tmux/screen", () => {
  const chain = (mux: string) =>
    fakePs({ 50: "40 node", 40: `30 ${mux}`, 30: "1 -zsh" });
  const withMux =
    (
      mux: string,
      env: NodeJS.ProcessEnv,
      reply: (
        cmd: string,
        args: string[],
      ) => Promise<{
        stdout: string;
        stderr: string;
        code: number;
      }>,
    ) =>
    () => {
      const ps = chain(mux);
      const run = async (cmd: string, args: string[]) =>
        cmd === "ps" ? ps.run(cmd, args) : reply(cmd, args);
      return checkAncestry({ startPid: 50, run, env });
    };
  const ok =
    (stdout: string, code = 0) =>
    async () => ({
      stdout,
      stderr: "",
      code,
    });
  const boom = async () => {
    throw new Error("spawn tmux ENOENT");
  };

  it("allows an attached tmux session", async () => {
    expect(
      await withMux("/opt/homebrew/bin/tmux", { TMUX: "/t,1,0" }, ok("1\n"))(),
    ).toEqual({ ok: true });
  });
  it("refuses a detached tmux session", async () => {
    expect(await withMux("tmux", { TMUX: "/t,1,0" }, ok("0\n"))()).toEqual({
      ok: false,
      name: "a detached tmux session",
    });
  });
  it("refuses tmux when TMUX is unset", async () => {
    expect(await withMux("tmux", {}, ok("1\n"))()).toEqual({
      ok: false,
      name: "a detached tmux session",
    });
  });
  it("refuses tmux when the query throws", async () => {
    expect(await withMux("tmux", { TMUX: "x" }, boom)()).toEqual({
      ok: false,
      name: "a detached tmux session",
    });
  });
  const ls = (state: string) =>
    ok(
      `There is a screen on:\n\t123.pts-0.host\t(01/01/26 10:00:00)\t(${state})\n1 Socket in /tmp.\n`,
      1,
    );
  it("allows an attached screen session (non-zero exit)", async () => {
    expect(
      await withMux("SCREEN", { STY: "123.pts-0.host" }, ls("Attached"))(),
    ).toEqual({ ok: true });
  });
  it("refuses a detached screen session", async () => {
    expect(
      await withMux("screen", { STY: "123.pts-0.host" }, ls("Detached"))(),
    ).toEqual({ ok: false, name: "a detached screen session" });
  });
  it("refuses screen when STY is unset", async () => {
    expect(await withMux("screen", {}, ls("Attached"))()).toEqual({
      ok: false,
      name: "a detached screen session",
    });
  });
});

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

  it("allows a comm path with spaces", async () => {
    const { run } = fakePs({
      50: "40 -zsh",
      40: "1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron",
    });
    expect(await checkAncestry({ startPid: 50, run })).toEqual({ ok: true });
  });

  it.each([
    ["script", "/usr/bin/script"],
    ["expect", "expect"],
    ["unbuffer", "/opt/homebrew/bin/unbuffer"],
    ["python3.12", "/usr/bin/python3.12"],
    ["claude", "/Users/x/.local/bin/claude"],
    [
      "/Users/x/.local/share/claude/versions/2.1.0",
      "/Users/x/.local/share/claude/versions/2.1.0",
    ],
    ["codex-cli", "codex-cli"],
  ])("refuses an ancestor %s", async (name, comm) => {
    const { run } = fakePs({ 50: "40 node", 40: `30 ${comm}`, 30: "1 -zsh" });
    expect(await checkAncestry({ startPid: 50, run })).toEqual({
      ok: false,
      name,
    });
  });

  it.each([
    [
      "claude-code",
      "node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
    ],
    ["codex", "node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"],
  ])("refuses a node-hosted %s by its script path", async (_l, args) => {
    const { run } = fakePs(
      { 50: "40 node", 40: "30 node", 30: "1 -zsh" },
      { 40: args },
    );
    expect(await checkAncestry({ startPid: 50, run })).toEqual({
      ok: false,
      name: args.split(" ")[1],
    });
  });

  it("refuses when ps args fails", async () => {
    const run = async (_cmd: string, args: string[]) =>
      args[1] === "args="
        ? { stdout: "", stderr: "", code: 1 }
        : { stdout: "1 node\n", stderr: "", code: 0 };
    expect((await checkAncestry({ startPid: 50, run })).ok).toBe(false);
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

  it("refuses (fails closed) after 64 steps on a cycle", async () => {
    const { run, calls } = fakePs({ 50: "50 zsh" });
    expect(await checkAncestry({ startPid: 50, run })).toEqual({
      ok: false,
      name: "an unknown process (ancestry too deep)",
    });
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

  it("closes the first fd when the second open fails", () => {
    let n = 0;
    const closed: number[] = [];
    const openSync = () => {
      if (n++ === 0) return 7;
      throw new Error("EMFILE");
    };
    expect(() =>
      openTty({ openSync, closeSync: (fd) => closed.push(fd) }),
    ).toThrow(TtyUnavailableError);
    expect(closed).toEqual([7]);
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
