import { describe, it, expect, beforeEach, vi } from "vitest";
import { vol } from "memfs";
import {
  ProjectArtifactsCleaner,
  categoryIdFor,
  isUnderProjectArtifactRoots,
  tierFor,
} from "../../cleaners/projectArtifacts";
import { ExecTimeoutError } from "../../ub/exec";

const NOW = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;

/** Create files (path -> age in days); parent dirs get the same age. */
function mk(files: Record<string, number>): void {
  for (const [p, age] of Object.entries(files)) {
    const dir = p.slice(0, p.lastIndexOf("/"));
    vol.mkdirSync(dir, { recursive: true });
    vol.writeFileSync(p, "x");
    const t = (NOW - age * DAY) / 1000;
    vol.utimesSync(p, t, t);
    vol.utimesSync(dir, t, t);
  }
}

type RunResult = { stdout: string; stderr: string; code: number };
interface Fakes {
  lsof?: RunResult | Error;
  revParse?: RunResult;
  lsFiles?: RunResult;
  checkIgnore?: RunResult;
}

function fakeRun(f: Fakes = {}) {
  return vi.fn(async (cmd: string, args: string[]): Promise<RunResult> => {
    if (cmd === "lsof") {
      const r = f.lsof ?? { stdout: "", stderr: "", code: 1 };
      if (r instanceof Error) throw r;
      return r;
    }
    if (args.includes("rev-parse")) {
      const dir = args[1];
      return (
        f.revParse ?? { stdout: `${dir}\n${dir}/.git\n`, stderr: "", code: 0 }
      );
    }
    if (args.includes("check-ignore"))
      return f.checkIgnore ?? { stdout: "", stderr: "", code: 0 };
    if (args.includes("ls-files"))
      return f.lsFiles ?? { stdout: "", stderr: "", code: 0 };
    throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
  });
}

function make(f: Fakes = {}, extra: Record<string, unknown> = {}) {
  const run = fakeRun(f);
  const c = new ProjectArtifactsCleaner({
    roots: ["/r"],
    run: run as never,
    now: () => NOW,
    ...extra,
  });
  vi.spyOn(c as never, "getDirectorySize" as never).mockResolvedValue(
    100 as never,
  );
  return { c, run };
}

async function paths(c: ProjectArtifactsCleaner): Promise<string[]> {
  return (await c.getCacheCategories()).map((x) => x.paths[0]).sort();
}

beforeEach(() => {
  vol.reset();
});

describe("project-artifacts scan", () => {
  it("offers an artifact only beside its manifest or lockfile; never dist/build", async () => {
    mk({
      "/r/rs/Cargo.toml": 200,
      "/r/rs/target/debug/a": 200,
      "/r/orphan/target/x": 200,
      "/r/nolock/package.json": 200,
      "/r/nolock/node_modules/x": 200,
      "/r/js/package.json": 200,
      "/r/js/yarn.lock": 200,
      "/r/js/node_modules/x": 200,
      "/r/js/.next/x": 200,
      "/r/js/dist/x": 200,
      "/r/js/build/x": 200,
      "/r/bun/bun.lockb": 200,
      "/r/bun/node_modules/x": 200,
      "/r/py/requirements-dev.txt": 200,
      "/r/py/.venv/x": 200,
      "/r/mono/turbo.json": 200,
      "/r/mono/.turbo/x": 200,
      "/r/nopy/.venv/x": 200,
    });
    const { c } = make();
    expect(await paths(c)).toEqual([
      "/r/bun/node_modules",
      "/r/js/.next",
      "/r/js/node_modules",
      "/r/mono/.turbo",
      "/r/py/.venv",
      "/r/rs/target",
    ]);
    const cat = (await c.getCacheCategories())[0];
    expect(cat.matched).toBe(true);
    expect(cat.id).toBe(categoryIdFor(cat.paths[0]));
  });

  it("finds artifacts up to depth 5 and not below", async () => {
    mk({
      "/r/1/2/3/4/Cargo.toml": 200,
      "/r/1/2/3/4/target/x": 200, // depth 5
      "/r/a/b/c/d/e/Cargo.toml": 200,
      "/r/a/b/c/d/e/target/x": 200, // depth 6
    });
    const { c } = make();
    expect(await paths(c)).toEqual(["/r/1/2/3/4/target"]);
  });

  it("fails closed on the node budget: the unfinished part offers nothing", async () => {
    mk({
      "/r/p1/Cargo.toml": 200,
      "/r/p1/target/x": 200,
      "/r/p2/Cargo.toml": 200,
      "/r/p2/target/x": 200,
    });
    // root(2) + p1(2) fit; p2's listing would overrun.
    const { c } = make({}, { nodeBudget: 4 });
    expect(await paths(c)).toEqual(["/r/p1/target"]);
    expect(c.lastScanPartial).toBe(true);
  });

  it("never crosses a symlink and never descends into .git or a found artifact", async () => {
    mk({
      "/elsewhere/Cargo.toml": 200,
      "/elsewhere/target/x": 200,
      "/r/p/Cargo.toml": 200,
      "/r/p/.git/sub/Cargo.toml": 200,
      "/r/p/.git/sub/target/x": 200,
      "/r/js/package-lock.json": 200,
      "/r/js/node_modules/dep/package-lock.json": 200,
      "/r/js/node_modules/dep/node_modules/x": 200,
    });
    vol.symlinkSync("/elsewhere", "/r/link");
    vol.symlinkSync("/elsewhere/target", "/r/p/target");
    const { c } = make();
    expect(await paths(c)).toEqual(["/r/js/node_modules"]);
  });

  it("skips excluded prefixes", async () => {
    mk({ "/r/a/Cargo.toml": 200, "/r/a/target/x": 200 });
    const { c } = make({}, { exclude: ["/r/a"] });
    expect(await paths(c)).toEqual([]);
  });

  it("idle clock uses the newest mtime inside the artifact", async () => {
    mk({
      "/r/a/Cargo.toml": 200,
      "/r/a/target/old": 200,
      "/r/a/target/deep/fresh": 5,
    });
    vol.utimesSync(
      "/r/a/target",
      (NOW - 200 * DAY) / 1000,
      (NOW - 200 * DAY) / 1000,
    );
    const { c } = make();
    const [cat] = await c.getCacheCategories();
    expect(cat.ageInDays).toBe(5);
    expect(cat.safety).toBe("caution");
  });

  it("idle clock sees sources in subdirectories, not just top-level files", async () => {
    mk({
      "/r/a/Cargo.toml": 200,
      "/r/a/target/x": 200,
      "/r/a/src/deep/main.rs": 3,
    });
    const { c } = make();
    const [cat] = await c.getCacheCategories();
    expect(cat.ageInDays).toBe(3);
    expect(cat.safety).toBe("caution");
  });

  it("uses an old source file's age when it is the newest", async () => {
    mk({ "/r/a/Cargo.toml": 200, "/r/a/target/x": 200, "/r/a/main.rs": 40 });
    const { c } = make();
    const [cat] = await c.getCacheCategories();
    expect(cat.ageInDays).toBe(40);
    expect(cat.safety).toBe("probably-safe");
  });

  it("source walk skips artifact folders and .git", async () => {
    mk({
      "/r/a/Cargo.toml": 200,
      "/r/a/target/x": 200,
      "/r/a/.git/HEAD": 0,
      "/r/a/node_modules/m": 0,
    });
    const { c } = make();
    const [cat] = await c.getCacheCategories();
    expect(cat.ageInDays).toBe(200);
    expect(cat.safety).toBe("safe");
  });

  it("fails closed to caution when the source walk exceeds its budget", async () => {
    mk({
      "/r/a/Cargo.toml": 200,
      "/r/a/target/x": 200,
      "/r/a/src/a.rs": 200,
      "/r/a/src/b.rs": 200,
    });
    const { c } = make({}, { srcBudget: 2 });
    const [cat] = await c.getCacheCategories();
    expect(cat.safety).toBe("caution");
    expect(cat.description).toContain("unverified");
  });

  it("gives distinct ids to paths whose slugs collide", () => {
    expect(categoryIdFor("/r/My App/node_modules")).not.toBe(
      categoryIdFor("/r/My-App/node_modules"),
    );
    expect(categoryIdFor("/r/日本/target")).not.toBe(
      categoryIdFor("/r/中文/target"),
    );
  });

  it("scans through a symlinked root", async () => {
    mk({ "/real/a/Cargo.toml": 200, "/real/a/target/x": 200 });
    vol.symlinkSync("/real", "/link");
    const { c } = make({}, { roots: ["/link"] });
    expect(await c.isAvailable()).toBe(true);
    expect(await paths(c)).toEqual(["/real/a/target"]);
  });

  it("tiers by age; .venv and .claude/worktrees are always caution", async () => {
    mk({
      "/r/old/Cargo.toml": 100,
      "/r/old/target/x": 100,
      "/r/mid/Cargo.toml": 45,
      "/r/mid/target/x": 45,
      "/r/new/Cargo.toml": 10,
      "/r/new/target/x": 10,
      "/r/py/pyproject.toml": 400,
      "/r/py/.venv/x": 400,
      "/r/.claude/worktrees/w/Cargo.toml": 400,
      "/r/.claude/worktrees/w/target/x": 400,
    });
    const { c } = make();
    const tiers = Object.fromEntries(
      (await c.getCacheCategories()).map((x) => [x.paths[0], x.safety]),
    );
    expect(tiers).toEqual({
      "/r/old/target": "safe",
      "/r/mid/target": "probably-safe",
      "/r/new/target": "caution",
      "/r/py/.venv": "caution",
      "/r/.claude/worktrees/w/target": "caution",
    });
    expect(tierFor("C:\\r\\.claude\\worktrees\\w\\target", 400, true)).toBe(
      "caution",
    );
    expect(tierFor("/r/x/target", 400, false)).toBe("caution");
  });

  it("no roots: unavailable and no categories", async () => {
    mk({ "/r/a/Cargo.toml": 200, "/r/a/target/x": 200 });
    const { c } = make({}, { roots: [] });
    expect(await c.isAvailable()).toBe(false);
    expect(await c.getCacheCategories()).toEqual([]);
  });

  it("cargo and turbo defer to configured roots", () => {
    expect(isUnderProjectArtifactRoots("/r/a/target", ["/r"])).toBe(true);
    expect(isUnderProjectArtifactRoots("/r", ["/r"])).toBe(true);
    expect(isUnderProjectArtifactRoots("/rr/a/target", ["/r"])).toBe(false);
    expect(isUnderProjectArtifactRoots("/other/target", ["/r"])).toBe(false);
  });
});

describe("project-artifacts clear", () => {
  const ID = categoryIdFor("/r/a/target");
  beforeEach(() => {
    mk({ "/r/a/Cargo.toml": 200, "/r/a/target/debug/x": 200 });
  });

  it("dryRun touches nothing and spawns nothing", async () => {
    const { c, run } = make();
    const r = await c.clear(true);
    expect(r.clearedPaths).toEqual(["/r/a/target"]);
    expect(vol.existsSync("/r/a/target/debug/x")).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("clears an idle untracked artifact, keeps the folder, one lsof per batch", async () => {
    mk({ "/r/b/Cargo.toml": 200, "/r/b/target/y": 200 });
    const { c, run } = make();
    const r = await c.clear(false);
    expect(r.clearedPaths.sort()).toEqual(["/r/a/target", "/r/b/target"]);
    expect(vol.existsSync("/r/a/target")).toBe(true);
    expect(vol.readdirSync("/r/a/target")).toEqual([]);
    expect(vol.readdirSync("/r/b/target")).toEqual([]);
    expect(run.mock.calls.filter((x) => x[0] === "lsof")).toHaveLength(1);
  });

  it("outside a git repo it skips (fail closed) and says why", async () => {
    const { c } = make({
      revParse: {
        stdout: "",
        stderr: "fatal: not a git repository",
        code: 128,
      },
    });
    const r = await c.clearByCategory([ID], false);
    expect(r.clearedPaths).toEqual([]);
    expect(r.error).toMatch(/skipped by safety checks/);
    expect(vol.existsSync("/r/a/target/debug/x")).toBe(true);
  });

  it("says the process check is unavailable when lsof is missing", async () => {
    const { c } = make({
      lsof: Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" }),
    });
    const r = await c.clearByCategory([ID], false);
    expect(r.clearedPaths).toEqual([]);
    expect(r.error).toMatch(/process check unavailable/);
  });

  it("does not filter lsof by command name", async () => {
    const { c, run } = make();
    await c.clearByCategory([ID], false);
    const args = run.mock.calls.find((x) => x[0] === "lsof")![1] as string[];
    expect(args).not.toContain("-c");
    expect(args).toContain("cwd,txt");
  });

  const skips: [string, Fakes, (() => void)?][] = [
    [
      "tracked by git",
      { lsFiles: { stdout: "target/debug/x\n", stderr: "", code: 0 } },
    ],
    [
      "git ls-files fails",
      { lsFiles: { stdout: "", stderr: "boom", code: 1 } },
    ],
    [
      "git rev-parse fails oddly",
      { revParse: { stdout: "", stderr: "boom", code: 1 } },
    ],
    [
      "not ignored by git",
      { checkIgnore: { stdout: "", stderr: "", code: 1 } },
    ],
    [
      "git check-ignore fails",
      { checkIgnore: { stdout: "", stderr: "boom", code: 128 } },
    ],
    [
      "a framework Python holds the repo",
      {
        lsof: {
          stdout: "p9\ncPython\nn/r/a/.venv/bin/python\n",
          stderr: "",
          code: 0,
        },
      },
    ],
    ["index.lock present", {}, () => mk({ "/r/a/.git/index.lock": 0 })],
    [
      "a build tool holds the repo",
      { lsof: { stdout: "p4242\nccargo\nn/r/a\n", stderr: "", code: 0 } },
    ],
    ["lsof fails", { lsof: { stdout: "", stderr: "lsof: bad", code: 1 } }],
    ["lsof times out", { lsof: new ExecTimeoutError("lsof", 30_000) }],
    [
      "lsof missing",
      {
        lsof: Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" }),
      },
    ],
  ];
  for (const [why, fakes, setup] of skips) {
    it(`skips when ${why}`, async () => {
      setup?.();
      const { c } = make(fakes);
      const r = await c.clearByCategory([ID], false);
      expect(r.clearedPaths).toEqual([]);
      expect(r.clearedCategories).toEqual([]);
      expect(vol.existsSync("/r/a/target/debug/x")).toBe(true);
    });
  }

  it("clears when lsof exits 1 listing only unrelated holders", async () => {
    const { c } = make({
      lsof: { stdout: "p7\ncnode\nn/elsewhere\n", stderr: "", code: 1 },
    });
    const r = await c.clearByCategory([ID], false);
    expect(r.clearedPaths).toEqual(["/r/a/target"]);
  });

  it("ignores its own process in the lsof output", async () => {
    const { c } = make({
      lsof: {
        stdout: `p${process.pid}\ncnode\nn/r/a\n`,
        stderr: "",
        code: 0,
      },
    });
    const r = await c.clearByCategory([ID], false);
    expect(r.clearedPaths).toEqual(["/r/a/target"]);
  });

  it("skips when the artifact became a symlink after the scan", async () => {
    const { c } = make();
    await c.getCacheCategories();
    vol.rmSync("/r/a/target", { recursive: true });
    mk({ "/elsewhere/keep": 0 });
    vol.symlinkSync("/elsewhere", "/r/a/target");
    const r = await c.clearByCategory([ID], false);
    expect(r.clearedPaths).toEqual([]);
    expect(vol.existsSync("/elsewhere/keep")).toBe(true);
  });
});
