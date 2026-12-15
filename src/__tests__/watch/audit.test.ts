import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import {
  appendAudit,
  markIncompleteRuns,
  readAuditTail,
  verifyChain,
  type AuditDeps,
} from "../../watch/audit";
import { sha256 } from "../../watch/policy";
import { GENESIS_HASH, type AuditBody } from "../../watch/types";

const H = "/wh";
const F = `${H}/audit.jsonl`;

function deps(platform: NodeJS.Platform = "darwin") {
  const syncs: string[] = [];
  const d: AuditDeps = {
    now: () => Date.parse("2026-12-15T12:00:00Z"),
    platform,
    open: (async (...a: Parameters<typeof fs.promises.open>) => {
      const fh = await fs.promises.open(...a);
      const sync = fh.sync.bind(fh);
      fh.sync = async () => {
        syncs.push(String(a[0]));
        return sync();
      };
      return fh;
    }) as typeof fs.promises.open,
    fsyncDir: vi.fn(async () => undefined),
  };
  return { d, syncs };
}

const defer = (planId: string): AuditBody => ({
  type: "defer",
  planId,
  until: "2026-12-15T16:00:00.000Z",
  by: "tty",
});

const text = () => fs.readFileSync(F, "utf8");
const lines = () => text().split("\n").slice(0, -1);

beforeEach(() => {
  fs.rmSync(H, { recursive: true, force: true });
  fs.mkdirSync(H, { recursive: true });
});

async function three() {
  const { d } = deps();
  for (const id of ["a", "b", "c"]) await appendAudit(F, defer(id), d);
}

describe("appendAudit + verifyChain", () => {
  it("a chain of 3 verifies, seq from 1, genesis prev, 0600", async () => {
    const { d } = deps();
    const e1 = await appendAudit(F, defer("a"), d);
    expect(e1).toMatchObject({ seq: 1, prev: GENESIS_HASH, type: "defer" });
    await appendAudit(F, defer("b"), d);
    const e3 = await appendAudit(F, defer("c"), d);
    expect(e3.seq).toBe(3);
    expect(verifyChain(text())).toEqual({ ok: true, entries: 3 });
    expect(JSON.parse(lines()[1]).prev).toBe(e1.hash);
    expect(fs.statSync(F).mode & 0o777).toBe(0o600);
  });

  it("an edited payload breaks at its seq", async () => {
    await three();
    const l = lines();
    l[1] = l[1].replace('"planId":"b"', '"planId":"x"');
    expect(verifyChain(l.join("\n") + "\n")).toMatchObject({
      ok: false,
      brokenAt: 2,
    });
  });

  it("a removed line and a swapped order break at seq 2", async () => {
    await three();
    const [a, b, c] = lines();
    expect(verifyChain([a, c].join("\n") + "\n").brokenAt).toBe(2);
    expect(verifyChain([a, c, b].join("\n") + "\n").brokenAt).toBe(2);
    expect(verifyChain([b, a, c].join("\n") + "\n").brokenAt).toBe(1);
  });

  it("a re-hashed edit still breaks at the next entry's prev", async () => {
    await three();
    const l = lines().map((x) => JSON.parse(x));
    l[0].planId = "x";
    const { hash: _h, ...rest } = l[0];
    void _h;
    const { canonicalJSON } = await import("../../watch/policy");
    l[0].hash = sha256(canonicalJSON(rest));
    const t = l.map((x) => JSON.stringify(x)).join("\n") + "\n";
    expect(verifyChain(t)).toMatchObject({ ok: false, brokenAt: 2 });
  });

  it("torn tail → verify ok with warning → append truncates, records torn-tail, verifies", async () => {
    await three();
    fs.appendFileSync(F, '{"seq":4,"ty');
    expect(verifyChain(text())).toEqual({
      ok: true,
      entries: 3,
      tornTail: true,
    });
    const { d } = deps();
    const e = await appendAudit(F, defer("d"), d);
    expect(e.seq).toBe(5);
    const torn = JSON.parse(lines()[3]);
    expect(torn).toMatchObject({
      seq: 4,
      type: "torn-tail",
      droppedBytes: 12,
      droppedSha256: sha256('{"seq":4,"ty'),
    });
    expect(verifyChain(text())).toEqual({ ok: true, entries: 5 });
  });

  it("fsyncs the file on every append; the dir only on first create", async () => {
    const { d, syncs } = deps("darwin");
    await appendAudit(F, defer("a"), d);
    await appendAudit(F, defer("b"), d);
    expect(syncs).toEqual([F, F]);
    expect(d.fsyncDir).toHaveBeenCalledTimes(1);
    expect(d.fsyncDir).toHaveBeenCalledWith(H);
  });

  it("skips the dir fsync on win32", async () => {
    const { d } = deps("win32");
    await appendAudit(F, defer("a"), d);
    expect(d.fsyncDir).not.toHaveBeenCalled();
  });

  it("an append error throws", async () => {
    const { d } = deps();
    d.open = (async () => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    }) as typeof fs.promises.open;
    await expect(appendAudit(F, defer("a"), d)).rejects.toThrow("ENOSPC");
    fs.rmSync(H, { recursive: true, force: true });
    await expect(appendAudit(F, defer("a"), deps().d)).rejects.toThrow();
  });

  it("a mangled (non-torn) last line refuses to append", async () => {
    await three();
    fs.appendFileSync(F, "garbage\n");
    await expect(appendAudit(F, defer("d"), deps().d)).rejects.toThrow(
      /unreadable/,
    );
  });
});

describe("readAuditTail", () => {
  it("missing file → []; long file drops the partial first line", async () => {
    expect(await readAuditTail(F)).toEqual([]);
    const { d } = deps();
    // ~70 KiB of entries so the 64 KiB tail starts mid-line
    for (let i = 0; i < 260; i++) await appendAudit(F, defer(`p${i}`), d);
    expect(fs.statSync(F).size).toBeGreaterThan(64 * 1024);
    const tail = await readAuditTail(F);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.length).toBeLessThan(260);
    expect(tail[tail.length - 1].seq).toBe(260);
    expect(tail.every((e) => typeof e.seq === "number")).toBe(true);
    // appends still chain correctly past the 64 KiB window
    await appendAudit(F, defer("last"), d);
    expect(verifyChain(text())).toEqual({ ok: true, entries: 261 });
  });
});

describe("markIncompleteRuns", () => {
  it("appends run-incomplete once for a run-start with no run-end", async () => {
    const { d } = deps();
    const start = (planId: string): AuditBody => ({
      type: "run-start",
      planId,
      approved: [],
      allowManualIds: [],
      safetyHash: "h",
      statfsBefore: null,
    });
    await appendAudit(F, start("done"), d);
    await appendAudit(
      F,
      {
        type: "run-end",
        planId: "done",
        executed: [],
        changed: [],
        notReached: [],
        statfsBefore: null,
        statfsAfter: null,
      },
      d,
    );
    await appendAudit(F, start("crashed"), d);
    expect(await markIncompleteRuns(F, d)).toEqual(["crashed"]);
    expect(await markIncompleteRuns(F, d)).toEqual([]);
    const all = await readAuditTail(F);
    expect(all.filter((e) => e.type === "run-incomplete")).toHaveLength(1);
    expect(verifyChain(text()).ok).toBe(true);
  });
});
