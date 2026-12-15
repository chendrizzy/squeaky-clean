import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import {
  defaultVolumeDeps,
  enumerateVolumes,
  freeBytes,
  identityFromDiskutil,
} from "../../watch/volumes";
import { DATA_VOLUME } from "../../watch/home";

describe("watch volumes (real OS)", () => {
  let tmp: string | null = null;
  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  });

  it("real statfs on a temp dir gives a positive byte count", async () => {
    tmp = fs.mkdtempSync(os.tmpdir() + "/sq-watch-");
    const n = await freeBytes(tmp);
    expect(n).not.toBeNull();
    expect(n!).toBeGreaterThan(0);
  });

  it.skipIf(process.platform !== "darwin")(
    "read-only diskutil info -plist on the Data volume parses to a UUID and container ref",
    async () => {
      const id = identityFromDiskutil(
        await defaultVolumeDeps.diskutilInfo(DATA_VOLUME),
        DATA_VOLUME,
      );
      expect(id).not.toBe("dropped");
      if (id === "dropped") return;
      expect(id.uuid).toMatch(/^[0-9A-F-]{36}$/);
      expect(id.containerRef).toMatch(/^disk\d+$/);
      expect(id.internal).toBe(true);
      expect(id.totalBytes).toBeGreaterThan(0);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "enumeration finds the Data volume and, from the cache, spawns nothing",
    async () => {
      // never list /Volumes here: tests must not touch external drives (BOLT)
      const deps = { ...defaultVolumeDeps, readdir: async () => [] };
      const first = await enumerateVolumes({}, deps);
      expect(first.mounted.map((m) => m.mount)).toEqual([DATA_VOLUME]);
      let spawns = 0;
      const second = await enumerateVolumes(first.cache, {
        ...deps,
        diskutilInfo: async (m) => {
          spawns++;
          return defaultVolumeDeps.diskutilInfo(m);
        },
      });
      expect(second.mounted.map((m) => m.mount)).toEqual([DATA_VOLUME]);
      expect(spawns).toBe(0);
    },
  );
});
