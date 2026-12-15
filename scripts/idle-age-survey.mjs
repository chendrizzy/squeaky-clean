#!/usr/bin/env node
// A0b idle-age survey (READ-ONLY): idle age x physical bytes of project build
// artifacts under the given roots. Deletes nothing, follows no symlinks.
//
//   node scripts/idle-age-survey.mjs [root ...] [--depth 5] [--max-seconds 840]
//        [--find-budget 300000] [--artifact-budget 3000000] [--json]
//   node scripts/idle-age-survey.mjs --self-test
//
// Physical bytes = st_blocks * 512, each dev:ino counted once across the whole
// survey (pnpm/cargo hardlinks). Idle age = now - max(newest source mtime
// beside the artifact, newest mtime inside it). APFS clones still count in
// full: st_blocks cannot see shared extents.
import { promises as fs } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const LOCKFILES = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "npm-shrinkwrap.json",
];
// kind -> does the parent's entry set qualify this dir as that artifact?
const KINDS = {
  target: (sib) => sib.has("Cargo.toml"),
  node_modules: (sib) => LOCKFILES.some((l) => sib.has(l)),
  ".venv": () => true,
  ".next": () => true,
  ".turbo": () => true,
};
// Never descend into these while looking for artifacts.
const NO_DESCEND = new Set([".git", "node_modules", ".venv"]);
const BUCKETS = ["<30d", "30-90d", ">=90d"];
const DAY = 86400000;

function parseArgs(argv) {
  const o = {
    roots: [],
    depth: 5,
    maxSeconds: 840,
    findBudget: 300000,
    artifactBudget: 3000000,
    json: false,
    selfTest: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--self-test") o.selfTest = true;
    else if (a === "--depth") o.depth = Number(argv[++i]);
    else if (a === "--max-seconds") o.maxSeconds = Number(argv[++i]);
    else if (a === "--find-budget") o.findBudget = Number(argv[++i]);
    else if (a === "--artifact-budget") o.artifactBudget = Number(argv[++i]);
    else o.roots.push(a);
  }
  if (o.roots.length === 0) o.roots.push("/Volumes/CHENDRIX/GITHUB");
  return o;
}

async function readdirSafe(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
}

/** Breadth-first discovery; Dirent.isDirectory() is false for symlinks. */
async function findArtifacts(roots, opts, deadline) {
  const found = [];
  const queue = roots.map((r) => ({ dir: r, depth: 0 }));
  let visited = 0;
  let truncated = false;
  while (queue.length > 0) {
    if (visited >= opts.findBudget || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const { dir, depth } = queue.shift();
    visited++;
    const entries = await readdirSafe(dir);
    if (!entries) continue;
    const names = new Set(entries.map((e) => e.name));
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      const qualifies = KINDS[e.name]?.(names);
      if (qualifies) {
        found.push({ kind: e.name, dir: full, parent: dir, siblings: entries });
        continue;
      }
      if (NO_DESCEND.has(e.name) || depth + 1 > opts.depth) continue;
      queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return { found, visited, truncated };
}

/** Physical bytes (hardlinks once via `seen`) and newest mtime inside dir. */
async function measureArtifact(dir, seen, budget, deadline) {
  let bytes = 0;
  let newest = 0;
  let nodes = 0;
  let partial = false;
  const stack = [dir];
  while (stack.length > 0) {
    if (nodes >= budget || Date.now() > deadline) {
      partial = true;
      break;
    }
    const d = stack.pop();
    const entries = await readdirSafe(d);
    if (!entries) continue;
    const stats = await Promise.all(
      entries.map((e) =>
        fs.lstat(path.join(d, e.name), { bigint: false }).catch(() => null),
      ),
    );
    entries.forEach((e, i) => {
      const s = stats[i];
      if (!s) return;
      nodes++;
      if (s.mtimeMs > newest) newest = s.mtimeMs;
      if (e.isDirectory()) stack.push(path.join(d, e.name));
      const key = `${s.dev}:${s.ino}`;
      if (seen.has(key)) return;
      seen.add(key);
      bytes += s.blocks * 512;
    });
  }
  return { bytes, newest, nodes, partial };
}

/**
 * Newest source mtime beside the artifact, kept cheap: the parent's own
 * entries plus one level into non-artifact subdirs, at most `cap` stats.
 */
async function newestSourceMtime(parent, siblings, cap = 400) {
  let newest = 0;
  let n = 0;
  const skip = (name) =>
    name in KINDS || NO_DESCEND.has(name) || name === "dist" || name === "build";
  const consider = async (p) => {
    if (n++ >= cap) return;
    const s = await fs.lstat(p).catch(() => null);
    if (s && !s.isSymbolicLink() && s.mtimeMs > newest) newest = s.mtimeMs;
  };
  for (const e of siblings) {
    if (skip(e.name)) continue;
    const p = path.join(parent, e.name);
    if (e.isFile()) await consider(p);
    else if (e.isDirectory()) {
      const sub = (await readdirSafe(p)) ?? [];
      for (const f of sub) if (f.isFile()) await consider(path.join(p, f.name));
    }
    if (n >= cap) break;
  }
  return newest;
}

function bucketOf(ageDays) {
  if (ageDays < 30) return BUCKETS[0];
  if (ageDays < 90) return BUCKETS[1];
  return BUCKETS[2];
}

export async function survey(opts, now = Date.now()) {
  const deadline = now + opts.maxSeconds * 1000;
  const { found, visited, truncated } = await findArtifacts(
    opts.roots,
    opts,
    deadline,
  );
  const seen = new Set();
  const items = [];
  let partialCount = 0;
  for (const a of found) {
    if (Date.now() > deadline) {
      partialCount += found.length - items.length;
      break;
    }
    const m = await measureArtifact(a.dir, seen, opts.artifactBudget, deadline);
    const src = await newestSourceMtime(a.parent, a.siblings);
    const last = Math.max(m.newest, src);
    const ageDays = last > 0 ? (now - last) / DAY : Infinity;
    if (m.partial) partialCount++;
    items.push({
      kind: a.kind,
      dir: a.dir,
      bytes: m.bytes,
      ageDays,
      bucket: bucketOf(ageDays),
      worktree: a.dir.includes(`${path.sep}.claude${path.sep}worktrees${path.sep}`),
      partial: m.partial,
    });
  }
  return {
    items,
    found: found.length,
    visited,
    discoveryTruncated: truncated,
    partialCount,
  };
}

function table(items) {
  const rows = {};
  const add = (label, it) => {
    rows[label] ??= { count: 0, ...Object.fromEntries(BUCKETS.map((b) => [b, 0])) };
    rows[label][it.bucket] += it.bytes;
    rows[label].count++;
  };
  for (const it of items) {
    add(it.kind, it);
    add("ALL", it);
    if (it.worktree) add("worktrees (subset)", it);
  }
  return rows;
}

function printTable(rows) {
  const gib = (b) => (b / 2 ** 30).toFixed(2).padStart(8);
  console.log(
    `${"kind".padEnd(20)}${"count".padStart(6)}${BUCKETS.map((b) => b.padStart(9)).join("")}${"total".padStart(9)}  (GiB, physical)`,
  );
  for (const [label, r] of Object.entries(rows)) {
    const total = BUCKETS.reduce((s, b) => s + r[b], 0);
    console.log(
      `${label.padEnd(20)}${String(r.count).padStart(6)}${BUCKETS.map((b) => " " + gib(r[b])).join("")} ${gib(total)}`,
    );
  }
}

async function selfTest() {
  // Repo-local scratch (the internal disk may be nearly full).
  const base = path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".tmp-test");
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, "idle-age-survey-"));
  try {
    const mk = async (rel, bytes = 0, ageDays = 0) => {
      const p = path.join(root, rel);
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(p, Buffer.alloc(bytes));
      const t = new Date(Date.now() - ageDays * DAY);
      await fs.utimes(p, t, t);
      return p;
    };
    // Rust project, old: target qualifies (Cargo.toml beside it).
    await mk("rs/Cargo.toml", 10, 200);
    await mk("rs/target/debug/a.bin", 65536, 200);
    // Node project, fresh; a hardlinked file inside counts once.
    await mk("js/package-lock.json", 10, 1);
    const f = await mk("js/node_modules/x/big.bin", 65536, 1);
    await fs.link(f, path.join(root, "js/node_modules/x/big-link.bin"));
    // node_modules with no lockfile and target with no Cargo.toml: ignored.
    await mk("nolock/node_modules/y/f", 4096, 1);
    await mk("notrust/target/f", 4096, 1);
    // Worktree copy, mid-age.
    await mk("w/.claude/worktrees/one/Cargo.toml", 10, 60);
    await mk("w/.claude/worktrees/one/target/f", 4096, 60);
    // Symlinked artifact must not be followed or counted.
    await fs.symlink(path.join(root, "rs"), path.join(root, "link-to-rs"));
    // Fix the mtimes of the directories walked into (writes bumped them).
    for (const d of ["rs/target", "rs/target/debug", "rs", "w/.claude/worktrees/one/target", "w/.claude/worktrees/one"]) {
      const age = d.startsWith("rs") ? 200 : 60;
      const t = new Date(Date.now() - age * DAY);
      await fs.utimes(path.join(root, d), t, t);
    }

    const r = await survey({ ...parseArgs([root]), maxSeconds: 60 });
    const byDir = Object.fromEntries(
      r.items.map((i) => [path.relative(root, i.dir), i]),
    );
    assert.deepEqual(Object.keys(byDir).sort(), [
      "js/node_modules",
      "rs/target",
      "w/.claude/worktrees/one/target",
    ]);
    assert.equal(byDir["rs/target"].bucket, ">=90d");
    assert.equal(byDir["js/node_modules"].bucket, "<30d");
    assert.equal(byDir["w/.claude/worktrees/one/target"].bucket, "30-90d");
    assert.equal(byDir["w/.claude/worktrees/one/target"].worktree, true);
    // Hardlink counted once: well under two copies of 64 KiB (+ dir blocks).
    assert.ok(byDir["js/node_modules"].bytes >= 65536);
    assert.ok(byDir["js/node_modules"].bytes < 2 * 65536);
    console.log("self-test OK");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.selfTest) {
  await selfTest();
} else {
  const t0 = Date.now();
  const r = await survey(opts);
  const rows = table(r.items);
  if (opts.json) {
    console.log(JSON.stringify({ ...r, rows }, null, 2));
  } else {
    console.log(`roots: ${opts.roots.join(", ")}  depth<=${opts.depth}`);
    printTable(rows);
    console.log(
      `artifacts ${r.found}, dirs visited ${r.visited}${r.discoveryTruncated ? " (discovery TRUNCATED by budget)" : ""}, partial ${r.partialCount}, ${((Date.now() - t0) / 1000).toFixed(0)}s`,
    );
  }
}
