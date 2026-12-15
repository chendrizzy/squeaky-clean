import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import { runCheck, defaultCheckDeps } from "../../watch/check";
import { watchPaths, DATA_VOLUME } from "../../watch/home";
import { defaultVolumeDeps, identityFromDiskutil } from "../../watch/volumes";

describe.skipIf(process.platform !== "darwin")("watch check (real OS)", () => {
  let tmp: string | null = null;
  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  });

  it("background dry-run: a low internal drive decides 'notify' and writes nothing", async () => {
    tmp = fs.mkdtempSync(os.tmpdir() + "/sq-watch-home-");
    const id = identityFromDiskutil(
      await defaultVolumeDeps.diskutilInfo(DATA_VOLUME),
      DATA_VOLUME,
    );
    if (id === "dropped" || !id.uuid) throw new Error("no Data volume uuid");
    const posted: unknown[] = [];
    const res = await runCheck(
      { background: true, dryRun: true },
      {
        ...defaultCheckDeps(),
        paths: watchPaths(tmp),
        // never list /Volumes: tests must not touch external drives (BOLT)
        volumes: { ...defaultVolumeDeps, readdir: async () => [] },
        now: () => new Date(2026, 11, 15, 12, 0).getTime(), // outside quiet hours
        uptimeSec: () => 3600,
        env: {},
        // temp config: an impossible minimum makes the internal drive low
        loadConfig: () => ({
          diskWatch: {
            enabled: true,
            notifier: "osascript",
            volumes: [{ id: id.uuid, thresholdGiB: 1_000_000 }],
          },
        }),
        post: async (n) => {
          posted.push(n);
          return { ok: true };
        },
      },
    );
    expect(res.notices).toMatchObject([{ id: id.uuid, posted: false }]);
    expect(res.drives[id.uuid]).toMatchObject({
      status: "low",
      presence: "mounted",
    });
    expect(posted).toEqual([]);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
