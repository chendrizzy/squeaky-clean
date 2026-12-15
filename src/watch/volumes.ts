import * as fs from "fs";
import * as path from "path";
import { run } from "../ub/exec";
import { parseXmlPlist, type PlistValue } from "../ub/plist";
import { DATA_VOLUME } from "./home";

const VOLUMES_DIR = "/Volumes";
const FS_TIMEOUT_MS = 2_000;
const DISKUTIL_TIMEOUT_MS = 5_000;
const NETWORK_FS = new Set(["smbfs", "nfs", "afpfs", "webdav", "ftp", "cifs"]);

export class WatchTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} timed out after ${ms}ms`);
    this.name = "WatchTimeoutError";
  }
}

/** Races p against ms; the loser is ignored (fs.promises work runs on the threadpool and cannot be cancelled). */
export function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new WatchTimeoutError(what, ms)), ms);
    t.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

/** One mounted volume's identity, from diskutil (cached per mount+dev). */
export interface VolumeIdentity {
  /** VolumeUUID, else DiskUUID; null = not watchable */
  uuid: string | null;
  volumeName: string;
  containerRef: string | null;
  internal: boolean;
  totalBytes: number;
  fsType: string;
}

export type VolumeCacheEntry = (VolumeIdentity & { dev: number }) | "dropped";

export interface Mounted extends VolumeIdentity {
  mount: string;
  dev: number;
}

export interface VolumeDeps {
  readdir(p: string): Promise<string[]>;
  lstat(p: string): Promise<{ dev: number; isSymbolicLink(): boolean }>;
  /** `diskutil info -plist <mount>` stdout; throws on failure */
  diskutilInfo(mount: string): Promise<string>;
  statfs(
    p: string,
  ): Promise<{ bavail: number | bigint; bsize: number | bigint }>;
  fsTimeoutMs?: number;
  diskutilTimeoutMs?: number;
}

export const defaultVolumeDeps: VolumeDeps = {
  readdir: (p) => fs.promises.readdir(p),
  lstat: (p) => fs.promises.lstat(p),
  async diskutilInfo(mount) {
    const r = await run(
      "/usr/sbin/diskutil",
      ["info", "-plist", mount],
      DISKUTIL_TIMEOUT_MS,
    );
    if (r.code !== 0)
      throw new Error(`diskutil info exited ${r.code}: ${r.stderr.trim()}`);
    return r.stdout;
  },
  statfs: (p) => fs.promises.statfs(p),
};

const str = (d: Record<string, PlistValue>, k: string) =>
  typeof d[k] === "string" ? (d[k] as string) : null;

/** Parses diskutil output. "dropped" for disk images, network and read-only volumes. */
export function identityFromDiskutil(
  xml: string,
  mount: string,
): VolumeIdentity | "dropped" {
  const root = parseXmlPlist(xml);
  if (!root || typeof root !== "object" || Array.isArray(root))
    throw new Error("diskutil plist is not a dict");
  const d = root as Record<string, PlistValue>;
  const fsType = (str(d, "FilesystemType") ?? "").toLowerCase();
  const writable = d.WritableVolume ?? d.Writable;
  if (
    str(d, "BusProtocol") === "Disk Image" ||
    NETWORK_FS.has(fsType) ||
    writable === false
  )
    return "dropped";
  return {
    uuid: str(d, "VolumeUUID") ?? str(d, "DiskUUID"),
    // the Data volume is named "Data"; people know it as Macintosh HD
    volumeName:
      mount === DATA_VOLUME
        ? "Macintosh HD"
        : (str(d, "VolumeName") ?? path.basename(mount)),
    containerRef: str(d, "APFSContainerReference"),
    internal: d.Internal === true,
    totalBytes: typeof d.TotalSize === "number" ? d.TotalSize : 0,
    fsType,
  };
}

export interface Enumeration {
  mounted: Mounted[];
  /** mounts whose lstat or diskutil failed or timed out this tick */
  unknown: string[];
  /** cache of every candidate seen this tick (absent mounts pruned) */
  cache: Record<string, VolumeCacheEntry>;
  /** watchable volumes whose identity was read from diskutil this tick */
  newIdentities: Mounted[];
}

/** Async fs only; each call raced (lstat 2 s, diskutil 5 s). Steady state spawns nothing. */
export async function enumerateVolumes(
  prevCache: Record<string, VolumeCacheEntry>,
  deps: VolumeDeps = defaultVolumeDeps,
): Promise<Enumeration> {
  const fsMs = deps.fsTimeoutMs ?? FS_TIMEOUT_MS;
  const duMs = deps.diskutilTimeoutMs ?? DISKUTIL_TIMEOUT_MS;
  const out: Enumeration = {
    mounted: [],
    unknown: [],
    cache: {},
    newIdentities: [],
  };
  let volumesDev: number | null = null;
  let names: string[] = [];
  try {
    volumesDev = (await withTimeout(deps.lstat(VOLUMES_DIR), fsMs, "lstat"))
      .dev;
    names = await withTimeout(deps.readdir(VOLUMES_DIR), fsMs, "readdir");
  } catch {
    /* /Volumes unreadable: the internal drive is still checked */
  }
  const candidates = [
    DATA_VOLUME,
    ...names
      .filter(
        (n) => n !== "Recovery" && !n.startsWith("com.apple.TimeMachine."),
      )
      .map((n) => path.join(VOLUMES_DIR, n)),
  ];
  await Promise.all(
    candidates.map(async (mount) => {
      let st: { dev: number; isSymbolicLink(): boolean };
      try {
        st = await withTimeout(deps.lstat(mount), fsMs, `lstat ${mount}`);
      } catch {
        out.unknown.push(mount);
        return;
      }
      if (st.isSymbolicLink()) return;
      // a plain folder under /Volumes (not a mount) shares /Volumes' device
      if (mount !== DATA_VOLUME && st.dev === volumesDev) return;
      const key = `${mount}|${st.dev}`;
      let entry = prevCache[key];
      let fresh = false;
      if (!entry) {
        try {
          const id = identityFromDiskutil(
            await withTimeout(
              deps.diskutilInfo(mount),
              duMs,
              `diskutil ${mount}`,
            ),
            mount,
          );
          entry = id === "dropped" ? id : { ...id, dev: st.dev };
          fresh = true;
        } catch {
          out.unknown.push(mount); // not cached: retried next tick
          return;
        }
      }
      out.cache[key] = entry;
      if (entry === "dropped") return;
      const m: Mounted = { ...entry, mount, dev: st.dev };
      out.mounted.push(m);
      if (fresh && m.uuid) out.newIdentities.push(m);
    }),
  );
  return out;
}

/** statfs bavail*bsize, raced against 2 s. null when it throws, times out or is not a finite number. */
export async function freeBytes(
  mount: string,
  deps: Pick<VolumeDeps, "statfs" | "fsTimeoutMs"> = defaultVolumeDeps,
): Promise<number | null> {
  try {
    const s = await withTimeout(
      deps.statfs(mount),
      deps.fsTimeoutMs ?? FS_TIMEOUT_MS,
      `statfs ${mount}`,
    );
    const n = Number(s.bavail) * Number(s.bsize);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}
