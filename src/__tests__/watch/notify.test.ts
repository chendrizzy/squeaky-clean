import { describe, it, expect, vi } from "vitest";
import {
  defaultNotifyDeps,
  groupFor,
  postNotification,
  sanitizeName,
  type NotifyDeps,
} from "../../watch/notify";

const TN = "/opt/homebrew/bin/terminal-notifier";
function deps(opts: { tn?: boolean; code?: number } = {}) {
  const run = vi.fn(async () => ({
    stdout: "",
    stderr: "boom",
    code: opts.code ?? 0,
  }));
  const d: NotifyDeps = {
    run: run as unknown as NotifyDeps["run"],
    exists: async (p) =>
      p === TN ? (opts.tn ?? true) : p === "/usr/bin/osascript",
  };
  return { d, run };
}
const n = {
  group: groupFor("ABCDEF12-3456"),
  title: "squeaky-clean",
  message: 'Disk "x" \\ has 4 GiB',
};

describe("postNotification", () => {
  it("terminal-notifier: argv with a group, no -execute/-timeout", async () => {
    const { d, run } = deps();
    expect(await postNotification(n, "terminal-notifier", d)).toEqual({
      ok: true,
    });
    const [cmd, args] = run.mock.calls[0] as unknown as [string, string[]];
    expect(cmd).toBe(TN);
    expect(args).toEqual([
      "-title",
      "squeaky-clean",
      "-message",
      n.message,
      "-group",
      "com.squeaky-clean.watch.ABCDEF12",
    ]);
    expect(args).not.toContain("-execute");
    expect(args).not.toContain("-timeout");
  });

  it("osascript: the text is an argv item after --, never script source", async () => {
    const { d, run } = deps();
    await postNotification(n, "osascript", d);
    const [cmd, args] = run.mock.calls[0] as unknown as [string, string[]];
    expect(cmd).toBe("/usr/bin/osascript");
    const dash = args.indexOf("--");
    expect(args.slice(dash + 1)).toEqual([n.message]);
    for (const a of args.slice(0, dash)) {
      expect(a).not.toContain("Disk");
      expect(a).not.toContain("\\");
    }
  });

  it("uses only the saved backend: no fallback when it is missing or fails", async () => {
    const missing = deps({ tn: false });
    expect((await postNotification(n, "terminal-notifier", missing.d)).ok).toBe(
      false,
    );
    expect(missing.run).not.toHaveBeenCalled();
    const failing = deps({ code: 1 });
    const r = await postNotification(n, "terminal-notifier", failing.d);
    expect(r.ok).toBe(false);
    expect(failing.run).toHaveBeenCalledTimes(1);
  });

  it("the default runner refuses under VITEST (no real banner from tests)", async () => {
    const r = await postNotification(n, "osascript", {
      ...defaultNotifyDeps,
      exists: async () => true,
    });
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining("VITEST"),
    });
  });
});

describe("sanitizeName", () => {
  it("drops control characters and caps at 40", () => {
    expect(sanitizeName("Wo\u0007rk\n")).toBe("Work");
    expect(sanitizeName("x".repeat(60))).toHaveLength(40);
  });
});
