import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { race, TIMED_OUT } from "../../watch/estimate";
import { watchPaths } from "../../watch/home";
import { TEST_DELETE_ROOT_ENV } from "../../watch/types";
import {
  fakeCategory,
  fakePathFs,
  fakeResolver,
  RecordingCleaner,
  useTempRoot,
} from "./fakes";

describe("P4 lane 0 shared pieces", () => {
  it("watchPaths has the queue, queue lock and audit files", () => {
    const p = watchPaths("/w");
    expect(p.queue).toMatch(/queue\.json$/);
    expect(p.queueLock).toMatch(/queue\.lock$/);
    expect(p.audit).toMatch(/audit\.jsonl$/);
  });

  it("race returns the value or TIMED_OUT", async () => {
    expect(await race(Promise.resolve(1), 1000)).toBe(1);
    expect(await race(new Promise(() => undefined), 5)).toBe(TIMED_OUT);
  });
});

describe("RecordingCleaner", () => {
  const t = useTempRoot();

  it("registers the temp root and clears only inside it", async () => {
    expect(process.env[TEST_DELETE_ROOT_ENV]).toBe(t.current.root);
    const dir = t.current.dir("cache");
    t.current.file("cache/a");
    const c = new RecordingCleaner(
      "tmp",
      [fakeCategory({ id: "tmp-cache", paths: [dir] })],
      t.current.root,
    );
    const r = await c.clearByCategory(["tmp-cache"], false);
    expect(r.clearedPaths).toEqual([dir]);
    expect(c.cleared).toEqual([dir]);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("throws for a path outside its root and deletes nothing", async () => {
    const outside = t.current.path("..", "not-mine");
    const c = new RecordingCleaner(
      "tmp",
      [fakeCategory({ id: "x", paths: [outside] })],
      t.current.root,
    );
    await expect(c.clearByCategory(["x"], false)).rejects.toThrow(
      /outside the test root/,
    );
  });

  it("throws for a symlink inside its root that points outside; target intact", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "squeaky-out-"));
    fs.writeFileSync(path.join(outside, "keep"), "x");
    const link = t.current.path("link");
    fs.symlinkSync(outside, link);
    const viaParent = t.current.path("linkdir");
    fs.symlinkSync(outside, viaParent);
    try {
      for (const p of [link, path.join(viaParent, "keep")]) {
        const c = new RecordingCleaner(
          "tmp",
          [fakeCategory({ id: "x", paths: [p] })],
          t.current.root,
        );
        await expect(c.clearByCategory(["x"], false)).rejects.toThrow(
          /outside the test root/,
        );
      }
      expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("x");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("without a root records only; clear() throws; onScan sees each scan", async () => {
    const c = new RecordingCleaner("go-build", [
      fakeCategory({ id: "g", paths: ["/nowhere/g"] }),
    ]);
    const seen: number[] = [];
    c.onScan = (n) => seen.push(n);
    await c.clearByCategory(["g"], false);
    expect(c.cleared).toEqual(["/nowhere/g"]);
    await expect(c.clear()).rejects.toThrow(/never call clear/);
    expect(c.clearCalls).toHaveLength(1);
    expect(seen).toEqual([1]);
  });
});

describe("fake fs and resolver", () => {
  it("fakeResolver follows the longest link prefix", async () => {
    const r = fakeResolver({ "/Users/me/.cache": "/Volumes/BOLT/cache" });
    expect(await r("/Users/me/.cache/x")).toBe("/Volumes/BOLT");
    expect(await r("/Volumes/CHENDRIX/a")).toBe("/Volumes/CHENDRIX");
    expect(await r("/Users/me/other")).toBe("/");
    expect(r.calls).toHaveLength(3);
  });

  it("fakePathFs resolves links, reports dev and errors", async () => {
    const f = fakePathFs({
      "/Volumes/C/a": { dev: 7, entries: ["x"] },
      "/Volumes/C/l": { dev: 7, link: true, real: "/Volumes/C/a" },
      "/Volumes/C/bad": { dev: 7, error: "EIO" },
    });
    expect(await f.realpath("/Volumes/C/l")).toBe("/Volumes/C/a");
    expect((await f.lstat("/Volumes/C/l")).isSymbolicLink()).toBe(true);
    expect(await f.readdir("/Volumes/C/a")).toEqual(["x"]);
    await expect(f.lstat("/Volumes/C/gone")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(f.lstat("/Volumes/C/bad")).rejects.toMatchObject({
      code: "EIO",
    });
  });
});
