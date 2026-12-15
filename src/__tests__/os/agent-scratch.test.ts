import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AgentScratchCleaner } from "../../cleaners/agentScratch";
import { freedBytes } from "../../utils/volumes";

// Real rename into <volume>/.squeaky-trash/<date>, inside a temp folder that
// stands in for the volume (injected mount-root resolver and device ids).
// Fresh files read as 30 days idle because the cleaner's clock runs ahead.
const DAY = 86_400_000;
let vol: string; // stands in for the volume's mount root
let home: string;
let root: string;
let now: number;

function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function write(p: string, bytes: number) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "x".repeat(bytes));
}

function cleaner(devOf: (p: string) => number) {
  return new AgentScratchCleaner({
    now: () => now,
    home: () => home,
    settings: () => ({ roots: [root], activeNames: [], trashDays: 2 }),
    devOf: async (p) => devOf(p),
    mountRootOf: async () => vol,
  });
}

// "/" (and any drive root) is device 1; everything in the fake volume is 2.
const sameVolume = (p: string) => (p === path.parse(p).root ? 1 : 2);

beforeEach(() => {
  now = Date.now() + 30 * DAY;
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "sq-as-")),
  );
  vol = path.join(base, "vol");
  home = path.join(base, "home");
  root = path.join(vol, "scratch");
  write(path.join(root, "old-run", "a.bin"), 4096);
  write(path.join(root, "old-run", "sub", "b.bin"), 4096);
});

afterEach(() => {
  fs.rmSync(path.dirname(vol), { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("agent-scratch (real fs)", () => {
  it("moves a consented folder into .squeaky-trash/<date> and reports it as held", async () => {
    write(path.join(home, ".claude", "debug", "old.txt"), 2048);
    const c = cleaner(sameVolume);
    const move = `agent-scratch:${path.join(root, "old-run")}`;
    const del = "agent-scratch:claude-debug";
    const r = await c.clearByCategory(
      [move, del],
      false,
      undefined,
      [],
      [move],
    );

    const dest = path.join(vol, ".squeaky-trash", localDate(now), "old-run");
    expect(fs.existsSync(path.join(root, "old-run"))).toBe(false);
    expect(fs.readFileSync(path.join(dest, "sub", "b.bin")).length).toBe(4096);
    expect(fs.existsSync(path.join(home, ".claude", "debug", "old.txt"))).toBe(
      false,
    );

    const moved = r.categoryBreakdown!.find((b) => b.id === move)!.size;
    const deleted = r.categoryBreakdown!.find((b) => b.id === del)!.size;
    expect(r.heldBytes).toBe(moved);
    expect(freedBytes(r, false)).toBe(deleted); // held frees nothing yet
  });

  it("skips (never copies) when the trash is on a different device", async () => {
    const c = cleaner((p) =>
      p === path.parse(p).root ? 1 : p.startsWith(root) ? 2 : 3,
    );
    const move = `agent-scratch:${path.join(root, "old-run")}`;
    const r = await c.clearByCategory([move], false, undefined, [], [move]);
    expect(fs.existsSync(path.join(root, "old-run", "a.bin"))).toBe(true);
    expect(fs.existsSync(path.join(vol, ".squeaky-trash"))).toBe(false);
    expect(r.heldBytes).toBe(0);
    expect(freedBytes(r, false)).toBe(0);
  });

  it("refuses a volume that shares the boot volume's device", async () => {
    const c = cleaner(() => 1);
    const move = `agent-scratch:${path.join(root, "old-run")}`;
    await c.clearByCategory([move], false, undefined, [], [move]);
    expect(fs.existsSync(path.join(root, "old-run", "a.bin"))).toBe(true);
    expect(fs.existsSync(path.join(vol, ".squeaky-trash"))).toBe(false);
  });

  it("purges an old trash day for real and reports it as freed", async () => {
    const day = path.join(vol, ".squeaky-trash", localDate(now - 3 * DAY));
    write(path.join(day, "gone", "f.bin"), 4096);
    const c = cleaner(sameVolume);
    const id = "agent-scratch:squeaky-trash";
    const r = await c.clearByCategory([id], false, undefined, [], [id]);
    expect(fs.existsSync(day)).toBe(false);
    expect(r.heldBytes).toBe(0);
    expect(freedBytes(r, false)).toBe(r.sizeBefore);
    expect(r.sizeBefore).toBeGreaterThan(0);
  });
});
