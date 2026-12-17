import { describe, it, expect, vi } from "vitest";
import path from "node:path";

const root = path.resolve(__dirname, "../../..");
// The global test setup swaps fs for memfs; this test needs the real files.
const { readFileSync } =
  await vi.importActual<typeof import("node:fs")>("node:fs");
const cli = readFileSync(path.join(root, "src/cli.ts"), "utf8");
const docs = readFileSync(path.join(root, "docs/cli-reference.md"), "utf8");

// shortcut: regex over `<receiver>.command("name ...")`, not the commander program
// (importing src/cli.ts parses argv and runs). Upgrade if a command is built dynamically.
function commandsOn(...receivers: string[]): string[] {
  const re = /(\w+)\s*\.command\("([^"\s]+)/g;
  const out: string[] = [];
  for (const m of cli.matchAll(re))
    if (receivers.includes(m[1])) out.push(m[2]);
  return [...new Set(out)];
}

// A name is documented as `squeaky <name>` or a markdown heading containing it.
const documented = (prefix: string, name: string) =>
  docs.includes(`squeaky ${prefix}${name}`) ||
  new RegExp(`^#{1,6} .*\\b${prefix}${name}\\b`, "m").test(docs);

describe("docs/cli-reference.md covers the CLI", () => {
  it("finds the commands it is meant to check", () => {
    expect(commandsOn("program")).toEqual(
      expect.arrayContaining(["clean", "watch", "ub"]),
    );
    expect(commandsOn("watch")).toEqual(
      expect.arrayContaining(["setup", "review"]),
    );
  });

  it("documents every top-level command", () => {
    const missing = commandsOn("program").filter((n) => !documented("", n));
    expect(
      missing,
      `undocumented top-level commands: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("documents every watch subcommand", () => {
    const missing = commandsOn("watch").filter((n) => !documented("watch ", n));
    expect(
      missing,
      `undocumented watch subcommands: ${missing.join(", ")}`,
    ).toEqual([]);
  });
});
