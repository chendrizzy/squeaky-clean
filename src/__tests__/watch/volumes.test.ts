import { describe, it, expect } from "vitest";
import { enumerateVolumes, freeBytes } from "../../watch/volumes";
import { decide } from "../../watch/check";
import { parseDiskWatch } from "../../watch/config";
import { emptyState } from "../../watch/state";
import { DATA, GiB, fakeWorld } from "./fakes";

const base = () => [
  {
    mount: DATA,
    dev: 10,
    uuid: "INT",
    name: "Data",
    container: "disk3",
    free: 4 * GiB,
  },
  {
    mount: "/Volumes/BOLT",
    dev: 20,
    uuid: "BOLT",
    container: "disk5",
    free: 212 * GiB,
  },
  { mount: "/Volumes/BRICK", dev: 1 }, // plain folder: same dev as /Volumes
  { mount: "/Volumes/Macintosh HD", dev: 99, symlink: true },
  { mount: "/Volumes/Installer", dev: 30, uuid: "DMG", bus: "Disk Image" },
  { mount: "/Volumes/RO", dev: 31, uuid: "RO", writable: false },
  { mount: "/Volumes/NAS", dev: 32, uuid: "NAS", fsType: "smbfs" },
  { mount: "/Volumes/Recovery", dev: 33, uuid: "REC" },
  {
    mount: "/Volumes/com.apple.TimeMachine.localsnapshots",
    dev: 34,
    uuid: "TM",
  },
];

describe("enumerateVolumes", () => {
  it("skips BRICK, symlinks, DMGs, read-only, network, Recovery, TM; keeps the Data volume", async () => {
    const w = fakeWorld(base());
    const en = await enumerateVolumes({}, w.deps);
    expect(en.mounted.map((m) => m.mount).sort()).toEqual([
      DATA,
      "/Volumes/BOLT",
    ]);
    const data = en.mounted.find((m) => m.mount === DATA)!;
    expect(data).toMatchObject({
      uuid: "INT",
      internal: true,
      volumeName: "Macintosh HD",
    });
    expect(w.calls.diskutil).not.toContain("/Volumes/BRICK");
    expect(w.calls.diskutil).not.toContain("/Volumes/Recovery");
    expect(w.calls.diskutil).not.toContain("/Volumes/Macintosh HD");
  });

  it("runs diskutil once per (mount, dev), again when dev changes; prunes absent mounts", async () => {
    const w = fakeWorld(base());
    const first = await enumerateVolumes({}, w.deps);
    expect(first.cache["/Volumes/Installer|30"]).toBe("dropped");
    w.calls.diskutil.length = 0;
    const second = await enumerateVolumes(first.cache, w.deps);
    expect(w.calls.diskutil).toEqual([]); // steady state: zero spawns
    expect(second.newIdentities).toEqual([]);
    w.find("/Volumes/BOLT")!.dev = 21;
    w.drives.splice(
      w.drives.findIndex((d) => d.mount === "/Volumes/Installer"),
      1,
    );
    const third = await enumerateVolumes(second.cache, w.deps);
    expect(w.calls.diskutil).toEqual(["/Volumes/BOLT"]);
    expect(Object.keys(third.cache).sort()).toEqual(
      [
        `${DATA}|10`,
        "/Volumes/BOLT|21",
        "/Volumes/NAS|32",
        "/Volumes/RO|31",
      ].sort(),
    );
  });

  it("logs identities only for watchable volumes", async () => {
    const en = await enumerateVolumes({}, fakeWorld(base()).deps);
    expect(en.newIdentities.map((m) => m.uuid).sort()).toEqual(["BOLT", "INT"]);
  });

  it("no VolumeUUID → DiskUUID; neither → not watchable (uuid null)", async () => {
    const w = fakeWorld([
      { mount: "/Volumes/FAT", dev: 40, diskUuid: "DISK-1" },
      { mount: "/Volumes/OLD", dev: 41 },
    ]);
    const en = await enumerateVolumes({}, w.deps);
    const by = Object.fromEntries(en.mounted.map((m) => [m.mount, m.uuid]));
    expect(by).toEqual({ "/Volumes/FAT": "DISK-1", "/Volumes/OLD": null });
    expect(en.newIdentities.map((m) => m.mount)).toEqual(["/Volumes/FAT"]);
  });

  it("a hung lstat makes that mount unknown, others still found", async () => {
    const w = fakeWorld([
      ...base(),
      { mount: "/Volumes/DEAD", dev: 50, uuid: "DEAD", lstat: "hang" },
    ]);
    const en = await enumerateVolumes({}, w.deps);
    expect(en.unknown).toContain("/Volumes/DEAD");
    expect(en.mounted.map((m) => m.uuid)).toContain("BOLT");
  });
});

describe("freeBytes", () => {
  it("statfs throws / NaN / never resolves → null; else bavail*bsize", async () => {
    const w = fakeWorld([
      { mount: "/a", dev: 1, free: "throw" },
      { mount: "/b", dev: 1, free: "nan" },
      { mount: "/c", dev: 1, free: "hang" },
      { mount: "/d", dev: 1, free: 8 * GiB },
    ]);
    expect(await freeBytes("/a", w.deps)).toBeNull();
    expect(await freeBytes("/b", w.deps)).toBeNull();
    expect(await freeBytes("/c", w.deps)).toBeNull();
    expect(await freeBytes("/d", w.deps)).toBe(8 * GiB);
  });
});

describe("containers and presence (decide over enumeration)", () => {
  const cfgOf = (raw: unknown) => {
    const r = parseDiskWatch(raw);
    if (!r.ok) throw new Error(r.error);
    return r.config;
  };
  const now = new Date(2026, 11, 15, 12, 0).getTime();

  it("two mounts in one container count as one; strictest threshold wins", async () => {
    const w = fakeWorld([
      {
        mount: "/Volumes/A",
        dev: 60,
        uuid: "A",
        container: "disk9",
        free: 30 * GiB,
      },
      {
        mount: "/Volumes/B",
        dev: 61,
        uuid: "B",
        container: "disk9",
        free: 30 * GiB,
      },
    ]);
    const en = await enumerateVolumes({}, w.deps);
    const cfg = cfgOf({
      enabled: true,
      volumes: [
        { id: "A", thresholdGiB: 15 },
        { id: "B", thresholdGiB: 50 },
      ],
    });
    const d = decide({
      cfg,
      prev: emptyState(),
      mounted: en.mounted,
      unknownMounts: [],
      free: { "/Volumes/A": 30 * GiB, "/Volumes/B": 30 * GiB },
      stamps: {},
      now,
      uptimeSec: 3600,
    });
    expect(d.notify).toEqual(["A"]);
    expect(d.drives.A.status).toBe("low");
    expect(d.drives.B.status).toBe("low");
    expect(d.drives.A.thresholdBytes).toBe(50 * GiB);
  });

  it("statfs that never resolves → that drive unknown, others evaluated; absent uuid → offline", async () => {
    const w = fakeWorld([
      { mount: "/Volumes/A", dev: 60, uuid: "A", free: "hang" },
      { mount: "/Volumes/B", dev: 61, uuid: "B", free: 1 * GiB },
    ]);
    const en = await enumerateVolumes({}, w.deps);
    const free = {
      "/Volumes/A": await freeBytes("/Volumes/A", w.deps),
      "/Volumes/B": await freeBytes("/Volumes/B", w.deps),
    };
    const d = decide({
      cfg: cfgOf({
        enabled: true,
        volumes: [
          { id: "A", thresholdGiB: 15 },
          { id: "B", thresholdGiB: 15 },
          { id: "GONE", thresholdGiB: 15 },
        ],
      }),
      prev: emptyState(),
      mounted: en.mounted,
      unknownMounts: en.unknown,
      free,
      stamps: {},
      now,
      uptimeSec: 3600,
    });
    expect(d.drives.A.presence).toBe("unknown");
    expect(d.drives.GONE.presence).toBe("offline");
    expect(d.notify).toEqual(["B"]);
  });
});
