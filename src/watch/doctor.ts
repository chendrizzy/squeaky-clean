import type { AgentStatus } from "./launchd";

// Disk-watch P3 lane B: `watch doctor`. Read-only: no write probes, no notifications.
// Everything it touches is injected, so the CLI lane wires config/home/notify
// (lane A) and the mocked suite runs it on any OS.

export type CheckLevel = "ok" | "warn" | "fail";
export interface DoctorCheck {
  name: string;
  level: CheckLevel;
  detail: string;
}

export interface DoctorDeps {
  platform: string;
  config: () => Promise<{
    ok: boolean;
    error?: string;
    unknownExcludes?: string[];
    schedulerEnabled?: boolean;
    notifier?: string;
    /** notify is "off": a missing notifier is then fine */
    notifyOff?: boolean;
  }>;
  plistPath: string;
  /** Plist text, or null when not installed. */
  readPlist: () => Promise<string | null>;
  lintPlist: () => Promise<boolean>;
  agentStatus: () => Promise<AgentStatus>;
  runNodeVersion: (node: string) => Promise<boolean>;
  exists: (p: string) => Promise<boolean>;
  /** True when the path resolves to the internal drive. */
  isInternal: (p: string) => Promise<boolean>;
  /** Lane A: mode 0700, owned, real dir, on internal drive, stamps present. */
  watchHome: () => Promise<{ ok: boolean; problems: string[] }>;
  logsDirExists: () => Promise<boolean>;
  notifierPresent: (name: string) => Promise<boolean>;
  fileSize: (p: string) => Promise<number | null>;
  tail: (p: string, lines: number) => Promise<string[]>;
  stderrLog: string;
  eventsLog: string;
  runningVersion: string;
  brewVersion: () => Promise<string | null>;
  /** P4, all optional so P3 callers keep working; each is skipped when absent. */
  now?: () => number;
  /** raw audit.jsonl text and its size, or null when there is no file */
  readAudit?: () => Promise<{ text: string; size: number } | null>;
  /** audit.ts verifyChain (pure) */
  verifyAudit?: (text: string) => {
    ok: boolean;
    entries: { type: string; planId?: string }[];
    brokenAt?: number;
    tornTail?: boolean;
  };
  /** raw queue.json text, or null when absent */
  readQueue?: () => Promise<string | null>;
  /** review needs agent.lock, which lives in the agent home (BOLT) */
  agentHome?: () => Promise<{ path: string; reachable: boolean }>;
}

const LOG_WARN_BYTES = 5 * 1024 * 1024;

/** First two <string> items of ProgramArguments: node and cli.js. */
export function parseProgramArgs(xml: string): string[] {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
    xml,
  );
  if (!m) return [];
  const un = (s: string): string =>
    s
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  return [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) =>
    un(x[1]),
  );
}

export async function runDoctor(d: DoctorDeps): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const add = (name: string, level: CheckLevel, detail: string): void => {
    out.push({ name, level, detail });
  };

  if (d.platform !== "darwin") {
    add("platform", "fail", "squeaky watch is macOS-only for now");
    return out;
  }

  // config
  const cfg = await d.config();
  if (cfg.ok) add("config", "ok", "config and diskWatch block valid");
  else add("config", "fail", cfg.error ?? "config invalid");
  if (cfg.unknownExcludes?.length)
    add(
      "excludeCleaners",
      "warn",
      `unknown cleaner ids ignored: ${cfg.unknownExcludes.join(", ")}`,
    );
  if (cfg.schedulerEnabled)
    add("scheduler", "warn", "scheduler is unused; see squeaky watch setup");

  // plist and job
  const xml = await d.readPlist();
  if (xml === null) {
    add("plist", "fail", `not installed (${d.plistPath})`);
  } else {
    const lintOk = await d.lintPlist();
    add(
      "plist",
      lintOk ? "ok" : "fail",
      lintOk ? d.plistPath : `plutil -lint failed: ${d.plistPath}`,
    );
    const [node, cli] = parseProgramArgs(xml);
    if (!node || !cli) {
      add("runtime", "fail", "plist ProgramArguments missing node or cli.js");
    } else {
      for (const [what, p] of [
        ["node", node],
        ["cli.js", cli],
      ] as const) {
        if (!(await d.exists(p)))
          add(what, "fail", `missing: ${p} (reinstall: squeaky watch install)`);
        else if (!(await d.isInternal(p)))
          add(what, "fail", `not on the internal drive: ${p}`);
        else add(what, "ok", p);
      }
      if (await d.exists(node))
        add(
          "node runs",
          (await d.runNodeVersion(node)) ? "ok" : "fail",
          `${node} --version`,
        );
    }
  }

  const st = await d.agentStatus();
  if (st.broken) {
    const tail = await d.tail(d.stderrLog, 3);
    add(
      "agent",
      "fail",
      `agent broken: ${st.reason}${tail.length ? `\n${tail.join("\n")}` : ""}`,
    );
  } else if (st.disabled) {
    add("agent", "fail", "disabled: re-enable in Login Items & Extensions");
  } else if (!st.loaded) {
    add("agent", "fail", "not loaded (run squeaky watch install)");
  } else {
    add("agent", "ok", `loaded, last exit ${st.lastExit ?? "unknown"}`);
  }

  // version drift
  const brew = await d.brewVersion();
  if (brew && brew !== d.runningVersion)
    add(
      "version",
      "warn",
      `Homebrew squeaky-clean is ${brew}, this run is ${d.runningVersion}`,
    );

  // watch home, logs, notifier
  const home = await d.watchHome();
  add(
    "watch home",
    home.ok ? "ok" : "fail",
    home.ok ? "ok" : home.problems.join("; "),
  );
  add(
    "log dir",
    (await d.logsDirExists()) ? "ok" : "fail",
    (await d.logsDirExists()) ? "present" : "missing (reinstall creates it)",
  );
  if (cfg.notifier) {
    const there = await d.notifierPresent(cfg.notifier);
    add(
      "notifier",
      there ? "ok" : "fail",
      there ? cfg.notifier : `notifier failing: ${cfg.notifier} not found`,
    );
  } else if (!cfg.notifyOff)
    add(
      "notifier",
      "warn",
      "notify is banner but no notifier is saved, so the agent will never post: run squeaky watch setup interactively",
    );

  for (const [name, p] of [
    ["events.jsonl", d.eventsLog],
    ["stderr log", d.stderrLog],
  ] as const) {
    const size = await d.fileSize(p);
    if (size !== null && size > LOG_WARN_BYTES)
      add(name, "warn", `${size} bytes (over 5 MB): ${p}`);
    else add(name, "ok", `${size ?? 0} bytes: ${p}`);
  }

  if (d.readAudit && d.verifyAudit) {
    const a = await d.readAudit();
    if (a) {
      const v = d.verifyAudit(a.text);
      const kb = `${Math.round(a.size / 1024)} KB`;
      if (!v.ok) add("audit chain", "fail", `BROKEN at seq ${v.brokenAt}`);
      else if (v.tornTail)
        add("audit chain", "warn", "torn tail (repaired on next write)");
      else if (a.size > LOG_WARN_BYTES)
        add(
          "audit chain",
          "warn",
          `ok (${v.entries.length} entries), ${kb}: over 5 MB`,
        );
      else add("audit chain", "ok", `ok (${v.entries.length} entries, ${kb})`);
      const ended = new Set(
        v.entries
          .filter((e) => e.type === "run-end" || e.type === "run-incomplete")
          .map((e) => e.planId),
      );
      for (const e of v.entries)
        if (e.type === "run-start" && !ended.has(e.planId))
          add("audit run", "warn", `run-start without run-end: ${e.planId}`);
    } else add("audit chain", "ok", "no audit log yet");
  }

  if (d.readQueue) {
    const raw = await d.readQueue();
    if (raw === null) add("queue", "ok", "no queue.json yet");
    else {
      try {
        const plans = (JSON.parse(raw) as { plans?: { expiresAt?: string }[] })
          .plans;
        if (!Array.isArray(plans)) throw new Error("no plans array");
        const now = (d.now ?? Date.now)();
        const live = plans.filter((p) => Date.parse(p.expiresAt ?? "") > now);
        add(
          "queue",
          "ok",
          `${live.length} live, ${plans.length - live.length} expired plan(s)`,
        );
      } catch (e) {
        add("queue", "fail", `queue.json unreadable: ${(e as Error).message}`);
      }
    }
  }

  if (d.agentHome) {
    const h = await d.agentHome();
    add(
      "agent home",
      h.reachable ? "ok" : "warn",
      h.reachable
        ? `review needs ${h.path}: reachable`
        : `review needs ${h.path}: offline (is BOLT mounted?)`,
    );
  }

  add(
    "external drives",
    "ok",
    "background access to external drives: not verified (no probe)",
  );
  return out;
}
