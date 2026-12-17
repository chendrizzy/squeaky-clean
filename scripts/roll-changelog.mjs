#!/usr/bin/env node
// Moves "## [Unreleased]" content under "## [X] - <date>" and leaves a fresh empty
// Unreleased above it. Run by .github/workflows/version-bump.yml in the release commit.
// Usage: node scripts/roll-changelog.mjs <version> [date] [file]
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const UNRELEASED = /^## \[Unreleased\][^\n]*$/m;
const ANY_VERSION = /^## \[/m;

export function rollChangelog(text, version, date) {
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`^## \\[${esc}\\]`, "m").test(text)) return text; // idempotent

  const m = UNRELEASED.exec(text);
  if (!m) {
    // No Unreleased heading: insert an empty one plus the version before the first release.
    const i = text.search(ANY_VERSION);
    const at = i === -1 ? text.length : i;
    return `${text.slice(0, at)}## [Unreleased]\n\n## [${version}] - ${date}\n\n- Maintenance release.\n\n${text.slice(at)}`;
  }
  const start = m.index + m[0].length;
  const rest = text.slice(start);
  const n = rest.search(ANY_VERSION);
  const body =
    (n === -1 ? rest : rest.slice(0, n)).trim() || "- Maintenance release.";
  const tail = n === -1 ? "" : rest.slice(n);
  return `${text.slice(0, m.index)}## [Unreleased]\n\n## [${version}] - ${date}\n\n${body}\n\n${tail}`.replace(
    /\n+$/,
    "\n",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [
    version,
    date = new Date().toISOString().slice(0, 10),
    file = "CHANGELOG.md",
  ] = process.argv.slice(2);
  if (!version) {
    console.error("usage: roll-changelog.mjs <version> [date] [file]");
    process.exit(2);
  }
  writeFileSync(file, rollChangelog(readFileSync(file, "utf8"), version, date));
}
