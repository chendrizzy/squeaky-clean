import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "path";
import { vol } from "memfs";
import { isWatchInvocation } from "../../watch/argv";

// Every module cli.ts dispatches to here is mocked before cli is imported: nothing real runs.
const h = vi.hoisted(() => ({
  status: vi.fn(),
  check: vi.fn(),
  setup: vi.fn(),
  clean: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../../commands/watch", () => ({
  watchStatusCommand: h.status,
  watchCheckCommand: h.check,
  watchSetupCommand: h.setup,
}));
vi.mock("../../commands/clean", () => ({ cleanCommand: h.clean }));
vi.mock("../../commands/update", () => ({ backgroundUpdateCheck: h.update }));

const PKG = path.resolve(__dirname, "../../../package.json");

async function runCli(argv: string[]): Promise<void> {
  process.argv = ["node", "squeaky", ...argv];
  vi.resetModules();
  await import("../../cli");
}

describe("squeaky watch parsing", () => {
  const argv0 = process.argv;
  beforeEach(() => {
    vol.fromJSON({
      [PKG]: JSON.stringify({
        name: "squeaky-clean",
        version: "0.0.0-test",
        description: "t",
      }),
    });
    for (const f of Object.values(h)) f.mockReset().mockResolvedValue(0);
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  });
  afterEach(() => {
    process.argv = argv0;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("`squeaky watch status --json` reads the global --json", async () => {
    await runCli(["watch", "status", "--json"]);
    await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(1));
    expect(h.status.mock.calls[0][0]).toMatchObject({ json: true });
  });

  it("`squeaky clean --json` still parses its flag", async () => {
    await runCli(["clean", "--json", "--dry-run"]);
    await vi.waitFor(() => expect(h.clean).toHaveBeenCalledTimes(1));
    expect(h.clean.mock.calls[0][0]).toMatchObject({
      json: true,
      dryRun: true,
    });
  });

  it("check --background --dry-run reaches check and skips the update check", async () => {
    await runCli(["watch", "check", "--background", "--dry-run"]);
    await vi.waitFor(() => expect(h.check).toHaveBeenCalledTimes(1));
    expect(h.check.mock.calls[0][0]).toMatchObject({
      background: true,
      dryRun: true,
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it("setup collects repeatable --drive and --exclude, and --no-install", async () => {
    await runCli([
      "watch",
      "setup",
      "--yes",
      "--drive",
      "Macintosh HD=15",
      "--drive",
      "BOLT=100",
      "--exclude",
      "BOLT:tmp",
      "--no-install",
    ]);
    await vi.waitFor(() => expect(h.setup).toHaveBeenCalledTimes(1));
    expect(h.setup.mock.calls[0][0]).toMatchObject({
      yes: true,
      drive: ["Macintosh HD=15", "BOLT=100"],
      exclude: ["BOLT:tmp"],
      install: false,
    });
  });
});

describe("isWatchInvocation", () => {
  it.each([
    [["watch", "check", "--background"], true],
    [["--json", "watch", "status"], true],
    [["--config", "/c.json", "watch", "check"], true],
    [["free", "--need", "20GiB"], true],
    [["--config", "/c.json", "free"], true],
    [["clean", "--include", "free"], false],
    [["clean", "--include", "watch"], false],
    [["--config", "watch", "clean"], false],
    [[], false],
  ])("%j → %s", (args, want) => {
    expect(isWatchInvocation(["node", "squeaky", ...args])).toBe(want);
  });
});
