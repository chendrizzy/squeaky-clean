import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "fs";
import path from "path";
import { vol, fs as mfs } from "memfs";
import { ConfigManager, defaultConfig } from "../../config/index";

// fs is memfs (src/test/setup.ts); homedir is /home/testuser.
const cfgPath = () => new ConfigManager().getConfigPath();

describe("ConfigManager strict load and atomic save", () => {
  beforeEach(() => vol.reset());

  it("loadStrict and loadStrictAsync read the --config file, not the default path", async () => {
    const p = cfgPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{"diskWatch": {"enabled": false}}');
    fs.mkdirSync("/tmp/cfg", { recursive: true });
    fs.writeFileSync(
      "/tmp/cfg/custom.json",
      '{"diskWatch": {"enabled": true}}',
    );
    const m = new ConfigManager();
    m.loadCustomConfig("/tmp/cfg/custom.json");
    expect(m.loadStrict().diskWatch?.enabled).toBe(true);
    expect((await m.loadStrictAsync()).diskWatch?.enabled).toBe(true);
    expect(m.get().diskWatch?.enabled).toBe(true);
    fs.writeFileSync("/tmp/cfg/custom.json", "{ not json");
    expect(() => m.loadStrict()).toThrow(/custom\.json.*corrupt/);
  });

  it("loadStrict returns defaults when no file exists", () => {
    expect(new ConfigManager().loadStrict().tools.npm).toBe(
      defaultConfig.tools.npm,
    );
  });

  it("loadStrict refuses a corrupt config while the lenient load still uses defaults", () => {
    const p = cfgPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "{ not json");
    const m = new ConfigManager();
    expect(m.get().tools.npm).toBe(defaultConfig.tools.npm);
    expect(() => m.loadStrict()).toThrow(/corrupt/);
  });

  it("loadStrictAsync: defaults when absent, merged when valid, refuses corrupt", async () => {
    const p = cfgPath();
    expect((await new ConfigManager().loadStrictAsync()).tools.npm).toBe(
      defaultConfig.tools.npm,
    );
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{"diskWatch": {"enabled": true}}');
    expect(
      (await new ConfigManager().loadStrictAsync()).diskWatch?.enabled,
    ).toBe(true);
    fs.writeFileSync(p, "{ not json");
    await expect(new ConfigManager().loadStrictAsync()).rejects.toThrow(
      /corrupt/,
    );
  });

  it("loadStrict refuses a corrupt config that carries a diskWatch block", () => {
    const p = cfgPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{"diskWatch": {"enabled": true, "volumes": [');
    expect(() => new ConfigManager().loadStrict()).toThrow(/corrupt/);
  });

  it("set() replaces diskWatch.volumes whole and keeps quietHours null", () => {
    const m = new ConfigManager();
    const v = (id: string) => ({ id, level: 1 as const, excludeCleaners: [] });
    const dw = {
      enabled: true,
      notify: "banner" as const,
      quietHours: null,
      defaults: { renotifyHours: 24, rearmMarginPct: 10 },
    };
    m.set({ diskWatch: { ...dw, volumes: [v("A"), v("B")] } });
    m.set({ diskWatch: { ...dw, volumes: [v("C")] } });
    const saved = new ConfigManager().loadStrict().diskWatch;
    expect(saved?.volumes.map((x) => x.id)).toEqual(["C"]);
    expect(saved?.quietHours).toBeNull();
  });

  it("loadStrict refuses a non-object config", () => {
    const p = cfgPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "[1,2]");
    expect(() => new ConfigManager().loadStrict()).toThrow(/not a JSON object/);
  });

  it("loadStrict merges a valid file over defaults", () => {
    const p = cfgPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ tools: { npm: false } }));
    const c = new ConfigManager().loadStrict();
    expect(c.tools.npm).toBe(false);
    expect(c.tools.yarn).toBe(defaultConfig.tools.yarn);
  });

  it("set() writes via temp file + rename and leaves no temp file", () => {
    const m = new ConfigManager();
    const renames: string[][] = [];
    const orig = mfs.renameSync;
    (mfs as any).renameSync = (a: string, b: string) => {
      renames.push([a, b]);
      return orig(a, b);
    };
    try {
      m.set({ output: { verbose: true } } as any);
    } finally {
      (mfs as any).renameSync = orig;
    }
    expect(renames).toHaveLength(1);
    expect(path.dirname(renames[0][0])).toBe(path.dirname(m.getConfigPath()));
    expect(renames[0][1]).toBe(m.getConfigPath());
    expect(
      JSON.parse(fs.readFileSync(m.getConfigPath(), "utf-8")).output.verbose,
    ).toBe(true);
    expect(fs.readdirSync(path.dirname(m.getConfigPath()))).toEqual([
      "config.json",
    ]);
  });

  it("a failed write throws, keeps the old file intact and removes the temp", () => {
    const m = new ConfigManager();
    m.set({ output: { verbose: true } } as any);
    const before = fs.readFileSync(m.getConfigPath(), "utf-8");
    const orig = mfs.renameSync;
    (mfs as any).renameSync = () => {
      throw new Error("EIO");
    };
    try {
      expect(() => m.set({ output: { verbose: false } } as any)).toThrow("EIO");
    } finally {
      (mfs as any).renameSync = orig;
    }
    expect(fs.readFileSync(m.getConfigPath(), "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(m.getConfigPath()))).toEqual([
      "config.json",
    ]);
  });

  describe("setPersistent", () => {
    const custom = () => {
      fs.mkdirSync("/tmp/cfg", { recursive: true });
      fs.writeFileSync("/tmp/cfg/c.json", '{"tools": {"npm": false}}');
      const m = new ConfigManager();
      m.loadCustomConfig("/tmp/cfg/c.json");
      return m;
    };

    it("writes the merged config atomically to the --config file, not the default path", () => {
      const m = custom();
      m.setPersistent({ diskWatch: { enabled: true } } as any);
      const onDisk = JSON.parse(fs.readFileSync("/tmp/cfg/c.json", "utf-8"));
      expect(onDisk.diskWatch.enabled).toBe(true);
      expect(onDisk.tools.npm).toBe(false);
      expect(m.get().diskWatch?.enabled).toBe(true);
      expect(fs.readdirSync("/tmp/cfg")).toEqual(["c.json"]);
      expect(fs.existsSync(new ConfigManager().getConfigPath())).toBe(false);
    });

    it("without a custom config behaves like set() and saves the default file", () => {
      const m = new ConfigManager();
      m.setPersistent({ output: { verbose: true } } as any);
      expect(
        JSON.parse(fs.readFileSync(m.getConfigPath(), "utf-8")).output.verbose,
      ).toBe(true);
    });

    it("a failed write throws and leaves no temp file", () => {
      const m = custom();
      const orig = mfs.renameSync;
      (mfs as any).renameSync = () => {
        throw new Error("EIO");
      };
      try {
        expect(() => m.setPersistent({ diskWatch: {} } as any)).toThrow("EIO");
      } finally {
        (mfs as any).renameSync = orig;
      }
      expect(fs.readdirSync("/tmp/cfg")).toEqual(["c.json"]);
    });

    it("set() with a custom config still does not write", () => {
      const m = custom();
      m.set({ diskWatch: { enabled: true } } as any);
      expect(fs.readFileSync("/tmp/cfg/c.json", "utf-8")).toBe(
        '{"tools": {"npm": false}}',
      );
      expect(m.getCustomConfigPath()).toBe("/tmp/cfg/c.json");
      expect(new ConfigManager().getCustomConfigPath()).toBeNull();
    });
  });
});
