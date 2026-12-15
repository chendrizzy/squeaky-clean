import { describe, expect, it } from "vitest";
import { CLEANING_PROFILES } from "../../safety";
import type { UserConfig } from "../../types";
import { parseDiskWatch, type DiskWatchConfig } from "../../watch/config";
import {
  buildUnattendedCriteria,
  canonicalJSON,
  classify,
  isMatched,
  safetyHash,
} from "../../watch/policy";
import { fakeCategory } from "./fakes";

const cat = fakeCategory;

describe("buildUnattendedCriteria", () => {
  it("tiers are within balanced and no manual consent", () => {
    const c = buildUnattendedCriteria();
    for (const t of c.safetyTiers!)
      expect(CLEANING_PROFILES.balanced.tiers).toContain(t);
    expect(c.safetyTiers).not.toContain("caution");
    expect(c.safetyTiers).not.toContain("manual");
    expect(c.allowManualIds).toEqual([]);
  });
});

describe("classify", () => {
  it("app-caches: unmatched App Support folder is excluded", () => {
    const c = cat({
      id: "app-caches-foo",
      paths: ["/Users/u/Library/Application Support/Foo"],
      safety: "probably-safe",
      matched: false,
    });
    expect(classify("app-caches", c)).toBe("excluded");
  });

  it("app-caches with matched missing is excluded", () => {
    const c = cat({ id: "app-caches-x", paths: ["/a"], safety: "safe" });
    expect(isMatched("app-caches", c)).toBe(false);
    expect(classify("app-caches", c)).toBe("excluded");
  });

  it("fixed-tier cleaners with matched missing are ready", () => {
    for (const id of ["tmp", "go-build", "node-gyp"])
      expect(classify(id, cat({ id: `${id}-x`, paths: ["/a"] }))).toBe("ready");
  });

  it("jetbrains .idea and Application Support items are excluded", () => {
    const idea = cat({
      id: "jetbrains-.idea",
      paths: ["/Users/u/code/proj/.idea"],
    });
    const support = cat({
      id: "jetbrains-JetBrains",
      paths: ["/Users/u/Library/Application Support/JetBrains"],
    });
    expect(classify("jetbrains", idea)).toBe("excluded");
    expect(classify("jetbrains", support)).toBe("excluded");
  });

  it("NEVER ids and legacy ids are excluded even when matched", () => {
    const c = cat({ id: "x", paths: ["/a"], matched: true, safety: "safe" });
    expect(classify("docker", c)).toBe("excluded");
    expect(classify("universal-binary", c)).toBe("excluded");
    expect(classify("npm", c)).toBe("excluded");
  });

  it("caution and manual are needs-look, never ready", () => {
    for (const safety of ["caution", "manual"] as const) {
      const c = cat({ id: "p", paths: ["/a"], matched: true, safety });
      expect(classify("project-artifacts", c)).toBe("needs-look");
    }
    // derived caution (critical priority) too
    const crit = cat({ id: "t", paths: ["/a"], priority: "critical" });
    expect(classify("tmp", crit)).toBe("needs-look");
  });

  it("matched safe and probably-safe are ready", () => {
    for (const safety of ["safe", "probably-safe"] as const)
      expect(
        classify(
          "agent-scratch",
          cat({ id: "s", paths: ["/a"], matched: true, safety }),
        ),
      ).toBe("ready");
  });
});

describe("safetyHash", () => {
  const user = (o: Partial<UserConfig> = {}) =>
    ({ protectedPaths: [], toolSettings: {}, ...o }) as unknown as UserConfig;
  const dw = (exclude: string[] = []): DiskWatchConfig => {
    const r = parseDiskWatch({
      volumes: [{ id: "UUID-1", excludeCleaners: exclude }],
    });
    if (!r.ok) throw new Error(r.error);
    return r.config;
  };
  const base = safetyHash(user(), dw());

  it("is a sha256 hex string", () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with a root, an exclude or protectedPaths", () => {
    const roots = user({
      toolSettings: {
        "project-artifacts": { roots: ["/code"] },
      } as UserConfig["toolSettings"],
    });
    expect(safetyHash(roots, dw())).not.toBe(base);
    expect(safetyHash(user(), dw(["tmp"]))).not.toBe(base);
    expect(safetyHash(user({ protectedPaths: ["/x"] }), dw())).not.toBe(base);
  });

  it("ignores settings of cleaners outside the allowlist", () => {
    const other = user({
      toolSettings: { npm: { enabled: false } } as UserConfig["toolSettings"],
    });
    expect(safetyHash(other, dw())).toBe(base);
  });

  it("is stable under key and array order", () => {
    const a = user({
      protectedPaths: ["/a", "/b"],
      toolSettings: {
        "agent-scratch": { roots: ["/r"], trashDays: 7 },
      } as unknown as UserConfig["toolSettings"],
    });
    const b = user({
      protectedPaths: ["/b", "/a"],
      toolSettings: {
        "agent-scratch": { trashDays: 7, roots: ["/r"] },
      } as unknown as UserConfig["toolSettings"],
    });
    expect(safetyHash(a, dw())).toBe(safetyHash(b, dw()));
  });
});

describe("canonicalJSON", () => {
  it("sorts keys, drops undefined, keeps array order unless asked", () => {
    expect(canonicalJSON({ b: 1, a: [2, 1], c: undefined })).toBe(
      '{"a":[2,1],"b":1}',
    );
    expect(canonicalJSON({ a: [2, 1] }, true)).toBe('{"a":[1,2]}');
  });
});
