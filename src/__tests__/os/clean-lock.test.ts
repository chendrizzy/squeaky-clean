import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { withCleanLock } from "../../ub/cleanLock";
import { ensureAgentHome } from "../../ub/paths";
import { acquireLock, readLock } from "../../ub/lock";
import { agentHomeDir } from "../../ub/paths";

// Real fs, temp agent home only. The lock (and agent home) exist only on macOS.
const onMac = it.skipIf(process.platform !== "darwin");
describe("withCleanLock", () => {
  let tmp: string;
  const saved = process.env.SQUEAKY_AGENT_HOME;
  beforeEach(() => {
    tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "clean-lock-")),
    );
    process.env.SQUEAKY_AGENT_HOME = path.join(tmp, "h");
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.SQUEAKY_AGENT_HOME;
    else process.env.SQUEAKY_AGENT_HOME = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  onMac("holds agent.lock while fn runs and releases it after", async () => {
    let during: unknown = null;
    await withCleanLock(async () => {
      during = await readLock(await ensureAgentHome());
    });
    expect(during).not.toBeNull();
    expect(await readLock(await ensureAgentHome())).toBeNull();
  });

  onMac("releases the lock when fn throws", async () => {
    await expect(
      withCleanLock(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await readLock(await ensureAgentHome())).toBeNull();
  });

  onMac(
    "refuses without running fn while another run holds the lock",
    async () => {
      const held = await acquireLock(await ensureAgentHome(), { waitMs: 0 });
      expect(held).not.toBeNull();
      let ran = false;
      await expect(
        withCleanLock(async () => {
          ran = true;
        }, 300),
      ).rejects.toThrow(/agent busy/);
      expect(ran).toBe(false);
      await held!.release();
    },
  );

  it("off macOS runs fn without the agent home or lock (no UB agent there)", async () => {
    const real = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      let ran = false;
      await withCleanLock(async () => {
        ran = true;
      });
      expect(ran).toBe(true);
      expect(fs.existsSync(path.join(tmp, "h"))).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", { value: real });
    }
  });

  it("never resolves to the real home under test without an override", () => {
    delete process.env.SQUEAKY_AGENT_HOME;
    expect(agentHomeDir()).toContain("squeaky-agent-home-test-");
    expect(agentHomeDir().startsWith(os.tmpdir())).toBe(true);
  });
});
