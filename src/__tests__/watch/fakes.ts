import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach } from "vitest";
import { BaseCleaner } from "../../cleaners/BaseCleaner";
import type {
  CacheCategory,
  CacheInfo,
  CacheType,
  ClearResult,
} from "../../types";
import { volumeOf, type VolumeResolver } from "../../utils/volumes";
import { TEST_DELETE_ROOT_ENV } from "../../watch/types";
import type { VolumeDeps } from "../../watch/volumes";
import type { StoreDeps } from "../../watch/check";
import { emptyState, type PauseInfo, type WatchState } from "../../watch/state";

export const GiB = 1024 ** 3;
export const DATA = "/System/Volumes/Data";

export interface FakeDrive {
  mount: string;
  dev: number;
  uuid?: string;
  diskUuid?: string;
  name?: string;
  container?: string;
  total?: number;
  /** bytes, or a failure mode */
  free?: number | "hang" | "throw" | "nan";
  bus?: string;
  writable?: boolean;
  fsType?: string;
  symlink?: boolean;
  lstat?: "hang";
}

export function plist(d: Record<string, string | number | boolean>): string {
  const v = (x: string | number | boolean) =>
    typeof x === "boolean"
      ? x
        ? "<true/>"
        : "<false/>"
      : typeof x === "number"
        ? `<integer>${x}</integer>`
        : `<string>${x}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries(
    d,
  )
    .map(([k, x]) => `<key>${k}</key>${v(x)}`)
    .join("")}</dict></plist>`;
}

const never = () => new Promise<never>(() => undefined);

/** A fake /Volumes world. /Volumes itself is dev 1. */
export function fakeWorld(drives: FakeDrive[]) {
  const calls = { diskutil: [] as string[], statfs: [] as string[] };
  const find = (p: string) => drives.find((d) => d.mount === p);
  const deps: VolumeDeps = {
    readdir: async () =>
      drives
        .filter((d) => d.mount.startsWith("/Volumes/"))
        .map((d) => d.mount.slice("/Volumes/".length)),
    lstat: async (p) => {
      if (p === "/Volumes") return { dev: 1, isSymbolicLink: () => false };
      const d = find(p);
      if (!d) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (d.lstat === "hang") return never();
      return { dev: d.dev, isSymbolicLink: () => !!d.symlink };
    },
    diskutilInfo: async (m) => {
      calls.diskutil.push(m);
      const d = find(m)!;
      const o: Record<string, string | number | boolean> = {
        VolumeName: d.name ?? m.split("/").pop()!,
        BusProtocol: d.bus ?? "USB",
        WritableVolume: d.writable ?? true,
        Internal: m === DATA,
        TotalSize: d.total ?? 1000 * GiB,
        FilesystemType: d.fsType ?? "apfs",
      };
      if (d.uuid) o.VolumeUUID = d.uuid;
      if (d.diskUuid) o.DiskUUID = d.diskUuid;
      if (d.container) o.APFSContainerReference = d.container;
      return plist(o);
    },
    statfs: async (m) => {
      calls.statfs.push(m);
      const f = find(m)?.free;
      if (f === "hang") return never();
      if (f === "throw" || f === undefined) throw new Error("EIO");
      if (f === "nan") return { bavail: NaN, bsize: 4096 };
      return { bavail: f / 4096, bsize: 4096 };
    },
    fsTimeoutMs: 20,
    diskutilTimeoutMs: 20,
  };
  return { deps, calls, drives, find };
}

/** In-memory store with failure switches. */
export function memStore(init?: Partial<WatchState>) {
  const s = {
    state: init ? ({ ...emptyState(), ...init } as WatchState) : null,
    stamps: {} as Record<string, number>,
    events: [] as Record<string, unknown>[],
    pause: null as PauseInfo | null,
    failWrite: null as string | null,
    failStamp: false,
    writes: 0,
  };
  const store: StoreDeps = {
    readState: async () => (s.state ? structuredClone(s.state) : emptyState()),
    writeStateAtomic: async (_p, st) => {
      if (s.failWrite)
        throw Object.assign(new Error(s.failWrite), { code: s.failWrite });
      s.writes++;
      s.state = structuredClone(st);
    },
    touchStamp: async (_p, id, now) => {
      if (s.failStamp) throw new Error("ENOENT stamp");
      s.stamps[id] = now;
    },
    stampTime: async (_p, id) => s.stamps[id] ?? null,
    appendEvent: async (_p, e) => {
      s.events.push(e);
    },
    readPause: async () => s.pause,
  };
  return { s, store };
}

// ---- P4 fixtures (lane 0; other lanes keep extra fakes in their own test files) ----

/** A CacheCategory with test defaults; `name` defaults to the id. */
export function fakeCategory(
  c: Partial<CacheCategory> & Pick<CacheCategory, "id" | "paths">,
): CacheCategory {
  return {
    name: c.id,
    description: "",
    priority: "normal",
    useCase: "development",
    ...c,
  };
}

/**
 * Recording fake cleaner. It inherits BaseCleaner.clearByCategory unchanged (so the §8.1 cleaner gate
 * accepts it and the real approvedPaths filter (§8.3) runs); only the delete primitive is replaced.
 * Without `root` it records paths and touches nothing. With `root` (a test's mkdtemp root) it also
 * clears the path for real, and throws for any path outside that root. clear() records and throws.
 */
export class RecordingCleaner extends BaseCleaner {
  type: CacheType = "other";
  description = "recording fake";
  /** paths clearByCategory asked to delete, in order */
  readonly cleared: string[] = [];
  readonly clearCalls: unknown[][] = [];
  scans = 0;
  /** runs before each scan with its 1-based number; mutate `categories` here to simulate drift */
  onScan?: (scan: number) => void;

  constructor(
    public name: string,
    public categories: CacheCategory[] = [],
    private readonly root?: string,
  ) {
    super();
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async getCacheInfo(): Promise<CacheInfo> {
    return {
      name: this.name,
      type: this.type,
      description: this.description,
      paths: this.categories.flatMap((c) => c.paths),
      isInstalled: true,
    };
  }

  async getCacheCategories(): Promise<CacheCategory[]> {
    this.onScan?.(++this.scans);
    return this.categories.map((c) => ({ ...c, paths: [...c.paths] }));
  }

  async clear(...args: unknown[]): Promise<ClearResult> {
    this.clearCalls.push(args);
    throw new Error(
      "RecordingCleaner.clear() called: watch code must never call clear()",
    );
  }

  protected async clearPath(p: string): Promise<void> {
    this.cleared.push(p);
    if (this.root === undefined) return;
    assertInside(this.root, p);
    await super.clearPath(p);
  }
}

/**
 * Throws unless `p` is strictly inside `root`, symlinks resolved: a symlink at `p` itself is refused,
 * and an existing `p` is checked by its realpath, so a link in a parent cannot point the delete outside.
 */
export function assertInside(root: string, p: string): void {
  const outside = () => new Error(`delete target outside the test root: ${p}`);
  let target = path.resolve(p);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw outside();
    target = fs.realpathSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const rel = path.relative(fs.realpathSync(root), target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw outside();
}

/**
 * Fake VolumeResolver for computeVolumeBreakdown: `links` maps a path prefix to its realpath prefix
 * (the longest prefix wins), then volumeOf() labels it. Records every call.
 */
export function fakeResolver(
  links: Record<string, string> = {},
): VolumeResolver & { calls: string[] } {
  const calls: string[] = [];
  const prefixes = Object.keys(links).sort((a, b) => b.length - a.length);
  const fn = async (p: string) => {
    calls.push(p);
    const pre = prefixes.find((x) => p === x || p.startsWith(x + "/"));
    return volumeOf(pre ? links[pre] + p.slice(pre.length) : p);
  };
  return Object.assign(fn, { calls });
}

export interface FakeNode {
  dev: number;
  /** realpath result; defaults to the path itself */
  real?: string;
  /** lstat().isSymbolicLink() */
  link?: boolean;
  /** readdir() names */
  entries?: string[];
  /** errno code every call on this path throws */
  error?: string;
}

/**
 * In-memory lstat/realpath/readdir for plan paths and mounts. A path missing from `nodes` throws
 * ENOENT, except that lstat of a path some node lists as `real` returns that node's dev.
 * Mutate `nodes` between calls to simulate a swap or unmount.
 */
export function fakePathFs(nodes: Record<string, FakeNode>) {
  const calls = {
    lstat: [] as string[],
    realpath: [] as string[],
    readdir: [] as string[],
  };
  const get = (p: string): FakeNode => {
    const n =
      nodes[p] ??
      Object.values(nodes).find((x) => x.real === p && !x.link && !x.error);
    if (!n || n.error) {
      const code = n?.error ?? "ENOENT";
      throw Object.assign(new Error(`${code}: ${p}`), { code });
    }
    return n;
  };
  return {
    nodes,
    calls,
    lstat: async (p: string) => {
      calls.lstat.push(p);
      const n = get(p);
      return { dev: n.dev, isSymbolicLink: () => !!n.link };
    },
    realpath: async (p: string) => {
      calls.realpath.push(p);
      return get(p).real ?? p;
    },
    readdir: async (p: string) => {
      calls.readdir.push(p);
      return [...(get(p).entries ?? [])];
    },
  };
}

export interface TempRoot {
  /** realpath of the mkdtemp dir (macOS: /private/var/...) */
  root: string;
  path(...parts: string[]): string;
  /** creates parents; returns the absolute path */
  file(rel: string, content?: string): string;
  dir(rel: string): string;
  cleanup(): void;
}

/**
 * A fresh mkdtemp root, registered as the only delete root (TEST_DELETE_ROOT_ENV) until cleanup().
 * In the mocked suite `fs` is memfs (src/test/setup.ts), so the root and every delete stay in memory;
 * under vitest.os.config.ts it is a real temp dir.
 */
export function makeTempRoot(prefix = "squeaky-p4-"): TempRoot {
  fs.mkdirSync(os.tmpdir(), { recursive: true }); // memfs starts empty
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  process.env[TEST_DELETE_ROOT_ENV] = root;
  const abs = (...parts: string[]) => path.join(root, ...parts);
  return {
    root,
    path: abs,
    file(rel, content = "x") {
      const p = abs(rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      return p;
    },
    dir(rel) {
      const p = abs(rel);
      fs.mkdirSync(p, { recursive: true });
      return p;
    },
    cleanup() {
      if (process.env[TEST_DELETE_ROOT_ENV] === root)
        delete process.env[TEST_DELETE_ROOT_ENV];
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** makeTempRoot per test: call at describe level; read `.current` inside a test. */
export function useTempRoot(prefix?: string): { current: TempRoot } {
  const ref = {} as { current: TempRoot };
  beforeEach(() => {
    ref.current = makeTempRoot(prefix);
  });
  afterEach(() => ref.current.cleanup());
  return ref;
}
