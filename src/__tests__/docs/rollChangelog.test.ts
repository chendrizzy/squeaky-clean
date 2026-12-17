import { describe, it, expect } from "vitest";
import { rollChangelog } from "../../../scripts/roll-changelog.mjs";

const head = "# Changelog\n\nIntro.\n\n";
const old = "## [0.6.4] - 2026-08-18\n\n- old\n";

describe("rollChangelog", () => {
  it("moves Unreleased content under the new version and leaves a fresh Unreleased", () => {
    const out = rollChangelog(
      `${head}## [Unreleased]\n\n### Added\n- thing\n\n${old}`,
      "0.7.0",
      "2026-12-16",
    );
    expect(out).toBe(
      `${head}## [Unreleased]\n\n## [0.7.0] - 2026-12-16\n\n### Added\n- thing\n\n${old}`,
    );
  });

  it("writes a maintenance line when Unreleased is empty", () => {
    const out = rollChangelog(
      `${head}## [Unreleased]\n\n${old}`,
      "0.7.0",
      "2026-12-16",
    );
    expect(out).toContain(
      "## [0.7.0] - 2026-12-16\n\n- Maintenance release.\n\n## [0.6.4]",
    );
    expect(out).toContain("## [Unreleased]\n\n## [0.7.0]");
  });

  it("is idempotent when the version heading already exists", () => {
    const once = rollChangelog(
      `${head}## [Unreleased]\n\n- a\n\n${old}`,
      "0.7.0",
      "2026-12-16",
    );
    expect(rollChangelog(once, "0.7.0", "2026-12-17")).toBe(once);
  });

  it("handles Unreleased as the last section and a missing Unreleased heading", () => {
    expect(rollChangelog(`${head}## [Unreleased]\n\n- a\n`, "1.0.0", "d")).toBe(
      `${head}## [Unreleased]\n\n## [1.0.0] - d\n\n- a\n`,
    );
    const noHeading = rollChangelog(`${head}${old}`, "0.7.0", "d");
    expect(noHeading).toContain("## [Unreleased]\n\n## [0.7.0] - d");
    expect(noHeading).toContain("## [0.6.4]");
  });
});
