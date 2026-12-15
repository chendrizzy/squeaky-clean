import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  ProjectArtifactsCleaner,
  categoryIdFor,
} from "../../cleaners/projectArtifacts";

// Real git + real lsof against a temp dir; never aimed at real folders.
const hasTools =
  process.platform !== "win32" &&
  !spawnSync("git", ["--version"]).error &&
  !spawnSync("lsof", ["-v"]).error;

const OLD = (Date.now() - 200 * 86_400_000) / 1000;

function git(dir: string, ...args: string[]): void {
  const r = spawnSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "-C", dir, ...args],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function ageAll(p: string): void {
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const c = path.join(p, e.name);
    if (e.isDirectory()) ageAll(c);
    fs.utimesSync(c, OLD, OLD);
  }
  fs.utimesSync(p, OLD, OLD);
}

describe.skipIf(!hasTools)("project-artifacts on a real git repo", () => {
  let root: string;
  let repo: string;
  let target: string;

  beforeEach(() => {
    // realpath: roots are scanned by real path (/var -> /private/var on macOS)
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sq-pa-")));
    repo = path.join(root, "proj");
    target = path.join(repo, "target");
    fs.mkdirSync(path.join(target, "debug"), { recursive: true });
    fs.writeFileSync(path.join(repo, "Cargo.toml"), "[package]\n");
    fs.writeFileSync(path.join(target, "debug", "bin"), "x");
    git(repo, "init", "-q");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function clearIt(): Promise<string[]> {
    ageAll(repo);
    const c = new ProjectArtifactsCleaner({ roots: [root] });
    const cats = await c.getCacheCategories();
    expect(cats.map((x) => x.paths[0])).toEqual([target]);
    expect(cats[0].safety).toBe("safe");
    const r = await c.clearByCategory([categoryIdFor(target)], false);
    return r.clearedPaths;
  }

  it("clears an ignored, idle artifact and keeps the folder", async () => {
    fs.writeFileSync(path.join(repo, ".gitignore"), "target/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    expect(await clearIt()).toEqual([target]);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("skips an artifact folder with tracked files", async () => {
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    expect(await clearIt()).toEqual([]);
    expect(fs.existsSync(path.join(target, "debug", "bin"))).toBe(true);
  });

  it("skips an untracked artifact that is not gitignored", async () => {
    git(repo, "add", "Cargo.toml");
    git(repo, "commit", "-qm", "init");
    expect(await clearIt()).toEqual([]);
    expect(fs.existsSync(path.join(target, "debug", "bin"))).toBe(true);
  });

  it("skips while the git index is locked", async () => {
    fs.writeFileSync(path.join(repo, ".gitignore"), "target/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    fs.writeFileSync(path.join(repo, ".git", "index.lock"), "");
    expect(await clearIt()).toEqual([]);
    expect(fs.existsSync(path.join(target, "debug", "bin"))).toBe(true);
  });
});
