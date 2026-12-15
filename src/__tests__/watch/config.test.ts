import { describe, it, expect } from "vitest";
import {
  defaultThresholdGiB,
  parseDiskWatch,
  thresholdBytes,
  watchCleanersFor,
  WATCH_ALLOWLIST,
  WATCH_NEVER_INCLUDE,
} from "../../watch/config";

const GiB = 1024 ** 3;

describe("diskWatch config", () => {
  it("absent block = disabled defaults", () => {
    const r = parseDiskWatch(undefined);
    expect(r.ok && r.config).toMatchObject({
      enabled: false,
      notify: "banner",
      quietHours: { start: "23:00", end: "08:00" },
      defaults: { renotifyHours: 24, rearmMarginPct: 10 },
      volumes: [],
    });
  });

  it("an invalid block refuses", () => {
    expect(parseDiskWatch({ notify: "loud" }).ok).toBe(false);
    expect(
      parseDiskWatch({ quietHours: { start: "25:00", end: "08:00" } }).ok,
    ).toBe(false);
    expect(parseDiskWatch({ volumes: [{ id: "" }] }).ok).toBe(false);
    expect(parseDiskWatch({ volumes: [{ id: "A" }, { id: "A" }] }).ok).toBe(
      false,
    );
  });

  it("unknown keys pass through at block, defaults and volume level", () => {
    const r = parseDiskWatch({
      future: 1,
      defaults: { snoozeHours: 4 },
      volumes: [{ id: "A", deferHours: 2 }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.config as Record<string, unknown>).future).toBe(1);
    expect((r.config.defaults as Record<string, unknown>).snoozeHours).toBe(4);
    expect((r.config.volumes[0] as Record<string, unknown>).deferHours).toBe(2);
    expect(r.config.volumes[0].level).toBe(1);
  });

  it("levels 0-2 are accepted, 3 and 4 rejected until P5", () => {
    for (const level of [3, 4])
      expect(parseDiskWatch({ volumes: [{ id: "A", level }] }).ok).toBe(false);
    for (const level of [0, 1, 2])
      expect(parseDiskWatch({ volumes: [{ id: "A", level }] }).ok).toBe(true);
  });

  it("P4 defaults: parseDiskWatch({}) and an old config get snoozeHours 4 and minUsefulGiB 1", () => {
    for (const raw of [
      {},
      undefined,
      { defaults: { renotifyHours: 12, rearmMarginPct: 5 } },
    ]) {
      const r = parseDiskWatch(raw);
      if (!r.ok) throw new Error(r.error);
      expect(r.config.defaults.snoozeHours).toBe(4);
      expect(r.config.defaults.minUsefulGiB).toBe(1);
    }
    expect(
      parseDiskWatch({ defaults: { snoozeHours: 0 } }).ok ||
        parseDiskWatch({ defaults: { snoozeHours: 169 } }).ok ||
        parseDiskWatch({ defaults: { minUsefulGiB: 0.01 } }).ok,
    ).toBe(false);
  });

  it("unknown excludeCleaners ids warn and are ignored", () => {
    const r = parseDiskWatch({
      volumes: [{ id: "A", label: "BOLT", excludeCleaners: ["nope", "tmp"] }],
    });
    expect(r.ok && r.warnings).toEqual([expect.stringContaining('"nope"')]);
    if (r.ok)
      expect(watchCleanersFor(r.config.volumes[0])).not.toContain("tmp");
  });

  it("config can never re-add a NEVER id", () => {
    const never = WATCH_NEVER_INCLUDE as readonly string[];
    expect(WATCH_ALLOWLIST.filter((c) => never.includes(c))).toEqual([]);
    const r = parseDiskWatch({ volumes: [{ id: "A", excludeCleaners: [] }] });
    if (!r.ok) throw new Error(r.error);
    expect(
      watchCleanersFor(r.config.volumes[0]).filter((c) => never.includes(c)),
    ).toEqual([]);
  });

  it("threshold default is clamp(5% of total, 10, 50) GiB for every drive, internal too", () => {
    expect(defaultThresholdGiB(460 * GiB)).toBe(23);
    expect(defaultThresholdGiB(100 * GiB)).toBe(10);
    expect(defaultThresholdGiB(4000 * GiB)).toBe(50);
    expect(thresholdBytes({}, 460 * GiB)).toBe(23 * GiB);
    expect(thresholdBytes({ thresholdGiB: 15 }, 460 * GiB)).toBe(15 * GiB);
  });
});
