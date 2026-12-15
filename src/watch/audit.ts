// audit.jsonl hash chain (plan §11). Appends happen under queue.lock only.
import * as fs from "fs";
import * as path from "path";
import { canonicalJSON, sha256 } from "./policy";
import {
  GENESIS_HASH,
  type AuditBody,
  type AuditEntry,
  type AuditHeader,
} from "./types";

export const AUDIT_TAIL_BYTES = 64 * 1024;

export interface AuditDeps {
  now(): number;
  platform: NodeJS.Platform;
  open: typeof fs.promises.open;
  /** fsync a directory so a new file's name is durable; skipped on win32 */
  fsyncDir(dir: string): Promise<void>;
}

export const defaultAuditDeps = (): AuditDeps => ({
  now: Date.now,
  platform: process.platform,
  open: fs.promises.open,
  fsyncDir: async (dir) => {
    const fh = await fs.promises.open(dir, "r");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  },
});

export const entryHash = (e: Omit<AuditEntry, "hash">): string =>
  sha256(canonicalJSON(e));

interface Tail {
  size: number;
  /** offset of `text` in the file */
  start: number;
  text: string;
}

async function readTail(fh: fs.promises.FileHandle): Promise<Tail> {
  const { size } = await fh.stat();
  const len = Math.min(size, AUDIT_TAIL_BYTES);
  const buf = Buffer.alloc(len);
  if (len > 0) await fh.read(buf, 0, len, size - len);
  return { size, start: size - len, text: buf.toString("utf8") };
}

/** Complete lines of a tail; a tail that starts mid-file drops its first (partial) line. */
function tailLines(t: Tail): string[] {
  const body = t.text.slice(0, t.text.lastIndexOf("\n") + 1);
  const lines = body.split("\n").slice(0, -1);
  return t.start > 0 ? lines.slice(1) : lines;
}

function lastLink(t: Tail, file: string): { seq: number; hash: string } {
  const lines = tailLines(t);
  if (lines.length === 0) {
    if (t.start > 0) throw new Error(`audit tail unreadable: ${file}`);
    return { seq: 0, hash: GENESIS_HASH };
  }
  try {
    const e = JSON.parse(lines[lines.length - 1]) as AuditEntry;
    if (Number.isInteger(e.seq) && /^[0-9a-f]{64}$/.test(e.hash))
      return { seq: e.seq, hash: e.hash };
  } catch {
    /* fallthrough */
  }
  // fail closed: a mangled last line means someone edited the file; doctor reports it
  throw new Error(`audit tail unreadable: ${file}`);
}

/**
 * Appends one entry (after repairing a torn tail with a `torn-tail` entry), fsyncs it and returns it.
 * Any error throws; callers decide (plan §8.2).
 */
export async function appendAudit(
  file: string,
  body: AuditBody,
  deps: AuditDeps = defaultAuditDeps(),
): Promise<AuditEntry> {
  const fh = await deps.open(file, "a+", 0o600);
  let created = false;
  let last: AuditEntry | undefined;
  try {
    let t = await readTail(fh);
    created = t.size === 0;
    const bodies: AuditBody[] = [];
    if (t.size > 0 && !t.text.endsWith("\n")) {
      const cut = t.text.lastIndexOf("\n");
      if (cut < 0 && t.start > 0)
        throw new Error(`audit tail unreadable: ${file}`);
      const keepTo = t.start + cut + 1;
      const dropped = t.text.slice(cut + 1);
      // Windows refuses ftruncate on an append-mode handle (EPERM): cut through an r+ handle.
      const cutFh = await deps.open(file, "r+");
      try {
        await cutFh.truncate(keepTo);
        await cutFh.sync();
      } finally {
        await cutFh.close();
      }
      bodies.push({
        type: "torn-tail",
        droppedBytes: t.size - keepTo,
        droppedSha256: sha256(dropped),
      });
      t = { ...t, size: keepTo, text: t.text.slice(0, cut + 1) };
    }
    bodies.push(body);
    let { seq, hash } = lastLink(t, file);
    let out = "";
    for (const b of bodies) {
      const head: Omit<AuditHeader, "hash"> = {
        seq: ++seq,
        ts: new Date(deps.now()).toISOString(),
        prev: hash,
      };
      const e = { ...head, ...b } as Omit<AuditEntry, "hash">;
      hash = entryHash(e);
      last = { ...e, hash } as AuditEntry;
      out += JSON.stringify(last) + "\n";
    }
    const buf = Buffer.from(out);
    // explicit position: O_APPEND ignores it on POSIX; memfs (mocked suite) needs it after a truncate
    await fh.write(buf, 0, buf.length, t.size);
    await fh.sync();
  } finally {
    await fh.close();
  }
  if (created && deps.platform !== "win32")
    await deps.fsyncDir(path.dirname(file)).catch(() => undefined);
  return last!;
}

/** Parsed complete entries from the last 64 KiB (status, incomplete runs). Missing file → []. */
export async function readAuditTail(
  file: string,
  deps: Pick<AuditDeps, "open"> = defaultAuditDeps(),
): Promise<AuditEntry[]> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await deps.open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  try {
    const out: AuditEntry[] = [];
    for (const l of tailLines(await readTail(fh))) {
      try {
        out.push(JSON.parse(l) as AuditEntry);
      } catch {
        /* doctor reports broken lines */
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}

export interface ChainCheck {
  ok: boolean;
  entries: number;
  /** seq position of the first bad line */
  brokenAt?: number;
  /** last line has no "\n": repaired by the next append */
  tornTail?: boolean;
}

/** Pure check of a whole audit.jsonl text. */
export function verifyChain(text: string): ChainCheck {
  const lines = text.split("\n");
  const tail = lines.pop()!; // "" when the file ends in "\n"
  let prev = GENESIS_HASH;
  for (let i = 0; i < lines.length; i++) {
    const seq = i + 1;
    let e: AuditEntry;
    try {
      e = JSON.parse(lines[i]) as AuditEntry;
    } catch {
      return { ok: false, entries: i, brokenAt: seq };
    }
    const { hash, ...rest } = e;
    if (e.seq !== seq || e.prev !== prev || entryHash(rest) !== hash)
      return { ok: false, entries: i, brokenAt: seq };
    prev = hash;
  }
  return tail
    ? { ok: true, entries: lines.length, tornTail: true }
    : { ok: true, entries: lines.length };
}

/**
 * Under queue.lock, by `review` and `free`: appends `run-incomplete` for every run-start in the tail that has
 * no later run-end (or run-incomplete). Returns the planIds marked.
 * shortcut: only the last 64 KiB is searched; a run-start older than that is not marked. Upgrade if
 * audit files grow past that between runs.
 */
export async function markIncompleteRuns(
  file: string,
  deps: AuditDeps = defaultAuditDeps(),
): Promise<string[]> {
  const open = new Set<string>();
  for (const e of await readAuditTail(file, deps)) {
    if (e.type === "run-start") open.add(e.planId);
    else if (e.type === "run-end" || e.type === "run-incomplete")
      open.delete(e.planId);
  }
  for (const planId of open)
    await appendAudit(file, { type: "run-incomplete", planId }, deps);
  return [...open];
}
