import { describe, expect, it, vi } from "vitest";
import { vol } from "memfs";

// Cross-cleaner path guard. Every registered cleaner runs getCacheInfo() and
// getCacheCategories() in a world where every probed path "exists", empty,
// size 0, no tool on PATH, nothing spawns. The static paths they report must
// not equal or nest inside another cleaner's (or their own other) path:
// overlaps double count sizes and let two cleaners delete the same bytes.
// app-caches discovers dynamically and de-dupes through rules.ts claims.
vi.mock("fs", async () => {
  const memfs = (await vi.importActual<typeof import("memfs")>("memfs")).fs;
  return new Proxy(memfs, {
    get(target, prop, receiver) {
      if (prop === "existsSync") return () => true;
      if (prop === "default") return receiver;
      return Reflect.get(target, prop, receiver);
    },
  });
});

vi.mock("../../utils/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fs")>();
  return {
    ...actual,
    pathExists: vi.fn(async () => true),
    getDirectorySize: vi.fn(async () => 0),
    getCachedDirectorySize: vi.fn(async () => 0),
    getCacheSize: vi.fn(async () => 0),
  };
});
vi.mock("../../utils/which", () => ({
  commandExists: vi.fn(async () => false),
  anyCommandExists: vi.fn(async () => false),
}));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const refuse = () => {
    throw new Error("no spawn in test");
  };
  return {
    ...actual,
    execSync: vi.fn(refuse),
    exec: vi.fn(refuse),
    execFile: vi.fn(refuse),
    spawn: vi.fn(refuse),
  };
});
vi.mock("execa", () => ({
  default: vi.fn(() => Promise.reject(new Error("no spawn in test"))),
  __esModule: true,
}));

import { CacheManager } from "../../cleaners";

// Lane A (project-artifacts) de-scopes these; drop from the list once merged.
const PENDING_LANE_A = new Set(["cargo", "turbo"]);
const DYNAMIC = new Set(["app-caches", "universal-binary", "tmp"]);

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
// Project-relative dirs (gradle/node-gyp "build" under cwd) only exist when
// that tool's own artifacts do; this harness fakes existence, so skip them.
const inCwd = (p: string): boolean =>
  norm(p).startsWith(norm(process.cwd()) + "/");
const overlaps = (a: string, b: string): boolean =>
  a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

async function collect(): Promise<Map<string, string[]>> {
  vol.reset();
  const manager = new CacheManager() as unknown as {
    cleaners: Map<
      string,
      {
        getCacheInfo(): Promise<{ paths?: string[] }>;
        getCacheCategories?(): Promise<Array<{ paths?: string[] }>>;
      }
    >;
  };
  const out = new Map<string, string[]>();
  for (const [name, cleaner] of manager.cleaners) {
    if (DYNAMIC.has(name) || PENDING_LANE_A.has(name)) continue;
    const paths = new Set<string>();
    try {
      for (const p of (await cleaner.getCacheInfo()).paths ?? [])
        if (!inCwd(p)) paths.add(norm(p));
    } catch {
      // a cleaner that cannot run here contributes nothing
    }
    try {
      for (const c of (await cleaner.getCacheCategories?.()) ?? [])
        for (const p of c.paths ?? []) if (!inCwd(p)) paths.add(norm(p));
    } catch {
      // as above
    }
    out.set(name, [...paths]);
  }
  return out;
}

describe("cross-cleaner path overlap", () => {
  it("collects paths from most cleaners (guards the harness)", async () => {
    const all = await collect();
    const withPaths = [...all.values()].filter((p) => p.length > 0).length;
    expect(withPaths).toBeGreaterThan(15);
  }, 60000);

  it("no cleaner path equals or nests inside another cleaner's path", async () => {
    const entries = [...(await collect()).entries()];
    const clashes: string[] = [];
    for (let i = 0; i < entries.length; i++)
      for (let j = i + 1; j < entries.length; j++)
        for (const a of entries[i][1])
          for (const b of entries[j][1])
            if (overlaps(a, b))
              clashes.push(
                `${entries[i][0]}: ${a}  <->  ${entries[j][0]}: ${b}`,
              );
    expect(clashes).toEqual([]);
  }, 60000);

  it("no path nests inside another path of the same cleaner", async () => {
    const clashes: string[] = [];
    for (const [name, paths] of await collect())
      for (const a of paths)
        for (const b of paths)
          if (a !== b && a.startsWith(b + "/"))
            clashes.push(`${name}: ${a} inside ${b}`);
    expect(clashes).toEqual([]);
  }, 60000);
});
