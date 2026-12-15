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
