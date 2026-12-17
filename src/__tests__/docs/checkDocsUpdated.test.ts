import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

const script = path.resolve(
  __dirname,
  "../../../scripts/check-docs-updated.sh",
);

function run(env: Record<string, string>) {
  const r = spawnSync("bash", [script], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

const code = "src/cleaners/npm.ts\nREADME.md";

describe("scripts/check-docs-updated.sh", () => {
  it("fails a fix: PR that changes src but not CHANGELOG", () => {
    const r = run({ PR_TITLE: "fix(npm): detect pnpm", CHANGED_FILES: code });
    expect(r.code).toBe(1);
    expect(r.out).toContain("## [Unreleased]");
    expect(r.out).toContain("no-docs-needed");
  });

  it("passes when CHANGELOG.md changed", () => {
    expect(
      run({ PR_TITLE: "feat: x", CHANGED_FILES: `${code}\nCHANGELOG.md` }).code,
    ).toBe(0);
  });

  it("ignores non-releasing titles and test-only src changes", () => {
    expect(run({ PR_TITLE: "chore: bump", CHANGED_FILES: code }).code).toBe(0);
    expect(run({ PR_TITLE: "docs: tweak", CHANGED_FILES: code }).code).toBe(0);
    const testsOnly = "src/__tests__/a.test.ts\nsrc/foo.spec.ts";
    expect(run({ PR_TITLE: "fix: t", CHANGED_FILES: testsOnly }).code).toBe(0);
  });

  it("honours the label and the body line, and the Revert subject", () => {
    const base = { PR_TITLE: "perf: faster", CHANGED_FILES: code };
    expect(run({ ...base, PR_LABELS: "bug, no-docs-needed" }).code).toBe(0);
    expect(
      run({ ...base, PR_BODY: "x\ndocs: not needed - internal" }).code,
    ).toBe(0);
    expect(run({ ...base, PR_LABELS: "bug" }).code).toBe(1);
    expect(
      run({ PR_TITLE: 'Revert "feat: x"', CHANGED_FILES: code }).code,
    ).toBe(1);
  });
});
