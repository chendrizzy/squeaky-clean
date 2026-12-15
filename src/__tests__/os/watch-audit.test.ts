import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  appendAudit,
  defaultAuditDeps,
  readAuditTail,
  verifyChain,
} from "../../watch/audit";

// Real fs on every OS: append + fsync (file, and dir off win32) + verify in a temp dir.
describe("watch audit chain on the real filesystem", () => {
  let tmp: string;
  let file: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "squeaky-audit-"));
    file = path.join(tmp, "audit.jsonl");
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("appends, fsyncs, repairs a torn tail and verifies", async () => {
    const d = defaultAuditDeps();
    for (const planId of ["a", "b"])
      await appendAudit(file, { type: "run-incomplete", planId }, d);
    fs.appendFileSync(file, '{"seq":3');
    expect(verifyChain(fs.readFileSync(file, "utf8")).tornTail).toBe(true);
    const e = await appendAudit(
      file,
      { type: "run-incomplete", planId: "c" },
      d,
    );
    expect(e.seq).toBe(4);
    const text = fs.readFileSync(file, "utf8");
    expect(verifyChain(text)).toEqual({ ok: true, entries: 4 });
    expect((await readAuditTail(file)).map((x) => x.type)).toEqual([
      "run-incomplete",
      "run-incomplete",
      "torn-tail",
      "run-incomplete",
    ]);
    if (process.platform !== "win32")
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
