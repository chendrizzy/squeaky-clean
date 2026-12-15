import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { vol } from "memfs";
import {
  ensureWatchHome,
  peekAgentLock,
  stampPath,
  watchHomeDir,
  watchPaths,
} from "../../watch/home";
import { newRunId } from "../../ub/lock";

const lockJson = () =>
  JSON.stringify({ runId: newRunId(), pid: 4242, processStart: "x" });

describe("watchHomeDir", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  it("makes no fs calls, in the test and the real branch", () => {
    const spies = [
      vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "statSync"),
      vi.spyOn(fs, "existsSync"),
      vi.spyOn(fs, "realpathSync"),
      vi.spyOn(fs.promises, "lstat"),
      vi.spyOn(fs.promises, "stat"),
      vi.spyOn(fs.promises, "realpath"),
    ];
    process.env.SQUEAKY_WATCH_HOME = "/tmp/w";
    expect(watchHomeDir()).toBe("/tmp/w");
    delete process.env.VITEST;
    delete process.env.NODE_ENV;
    expect(watchHomeDir()).toBe(
      path.join(
        "/home/testuser",
        "Library",
        "Application Support",
        "squeaky-clean-watch",
      ),
    );
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === "win32")("ensureWatchHome", () => {
  beforeEach(() => vol.reset());
  const p = watchPaths("/w/home");

  it("creates a 0700 home, stamps/ and empty stamp files; keeps existing stamps", async () => {
    await ensureWatchHome(["UUID-1"], p);
    expect(fs.statSync(p.home).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(stampPath(p, "config-notice"), "utf8")).toBe("");
    fs.writeFileSync(stampPath(p, "UUID-1"), "keep");
    await ensureWatchHome(["UUID-1"], p);
    expect(fs.readFileSync(stampPath(p, "UUID-1"), "utf8")).toBe("keep");
  });

  it("rejects a symlink", async () => {
    vol.mkdirSync("/w/real", { recursive: true, mode: 0o700 });
    vol.symlinkSync("/w/real", "/w/home");
    await expect(ensureWatchHome([], p)).rejects.toThrow(/symlink/);
  });

  it("rejects a group/other-accessible dir", async () => {
    vol.mkdirSync("/w/home", { recursive: true });
    fs.chmodSync("/w/home", 0o755);
    await expect(ensureWatchHome([], p)).rejects.toThrow(/group\/other/);
  });
});

describe("peekAgentLock (read-only)", () => {
  const enoent = Object.assign(new Error("x"), { code: "ENOENT" });

  it("unmounted agent home / no lock → not busy", async () => {
    const r = await peekAgentLock({
      readFile: async () => {
        throw enoent;
      },
      isStale: async () => {
        throw new Error("must not run");
      },
    });
    expect(r.state).toBe("free");
  });

  it("stale lock (dead pid) → not busy", async () => {
    const r = await peekAgentLock({
      readFile: async () => lockJson(),
      isStale: async () => true,
    });
    expect(r.state).toBe("free");
  });

  it("live holder → busy", async () => {
    const r = await peekAgentLock({
      readFile: async () => lockJson(),
      isStale: async () => false,
    });
    expect(r.state).toBe("busy");
    expect(r.message).toMatch(/agent busy/);
  });

  it("any other error → busy unknown", async () => {
    const r = await peekAgentLock({
      readFile: async () => {
        throw Object.assign(new Error("x"), { code: "EIO" });
      },
      isStale: async () => true,
    });
    expect(r.state).toBe("unknown");
    const r2 = await peekAgentLock({
      readFile: async () => lockJson(),
      isStale: async () => {
        throw new Error("ps failed");
      },
    });
    expect(r2.state).toBe("unknown");
  });
});
