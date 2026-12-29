import { describe, expect, it } from "vitest";
import {
  dateKey,
  durationLabel,
  inQuietHours,
  PACIFIC,
  ROME,
  romeAbbrev,
  localLabel,
  snowflakeTime,
  tzOffsetMinutes,
  zonedToUtc,
} from "../src/time";
import { idAt } from "./helpers";

describe("snowflakeTime", () => {
  it("decodes real post ids to their publication time", () => {
    // Real ids; times checked against codex-reset feed `at`.
    expect(snowflakeTime("2136995950824673692")?.toISOString()).toBe("2026-12-27T01:21:52.798Z");
    expect(snowflakeTime("2137338978378641753")?.toISOString()).toBe("2026-12-28T00:04:56.940Z");
  });
  it("round-trips synthetic ids", () => {
    expect(snowflakeTime(idAt("2027-03-27T18:00:00Z"))?.toISOString()).toBe("2027-03-27T18:00:00.000Z");
  });
  it("rejects non-snowflake ids", () => {
    expect(snowflakeTime("abc")).toBeNull();
    expect(snowflakeTime("12345")).toBeNull();
  });
});

describe("zone conversion (DST-aware)", () => {
  it("knows Rome and Pacific offsets in winter and summer", () => {
    expect(tzOffsetMinutes(new Date("2026-12-28T12:00:00Z"), ROME)).toBe(60);
    expect(tzOffsetMinutes(new Date("2026-07-01T12:00:00Z"), ROME)).toBe(120);
    expect(tzOffsetMinutes(new Date("2026-12-28T12:00:00Z"), PACIFIC)).toBe(-480);
    expect(tzOffsetMinutes(new Date("2026-07-01T12:00:00Z"), PACIFIC)).toBe(-420);
  });

  it("4pm Pacific on 13 Mar 2027 (PST) = 01:00 Rome (CET)", () => {
    const d = zonedToUtc(2027, 3, 13, 16, 0, PACIFIC);
    expect(d.toISOString()).toBe("2027-03-14T00:00:00.000Z");
    expect(localLabel(d, d)).toBe("01:00 CET");
  });

  it("late March gap: US already on PDT, Rome still on CET (8 h apart)", () => {
    // US switched 14 Mar 2027, EU switches 28 Mar 2027.
    const d = zonedToUtc(2027, 3, 20, 16, 0, PACIFIC);
    expect(d.toISOString()).toBe("2027-03-20T23:00:00.000Z");
    expect(localLabel(d, d)).toBe("00:00 CET");
  });

  it("EU spring-forward night (28 Mar 2027): 4pm PDT on 28 Mar = 01:00 CEST on 29 Mar", () => {
    const d = zonedToUtc(2027, 3, 28, 16, 0, PACIFIC);
    expect(d.toISOString()).toBe("2027-03-28T23:00:00.000Z");
    expect(romeAbbrev(d)).toBe("CEST");
    expect(localLabel(d, d)).toBe("01:00 CEST");
  });

  it("non-existent Rome time 02:30 on 28 Mar 2027 resolves after the gap", () => {
    const d = zonedToUtc(2027, 3, 28, 2, 30, ROME);
    expect(d.toISOString()).toBe("2027-03-28T01:30:00.000Z"); // = 03:30 CEST
  });

  it("late October gap: Rome back on CET (31 Oct 2027), US still PDT (until 7 Nov)", () => {
    const before = zonedToUtc(2027, 10, 30, 16, 0, PACIFIC);
    expect(localLabel(before, before)).toBe("01:00 CEST");
    const after = zonedToUtc(2027, 10, 31, 16, 0, PACIFIC);
    expect(after.toISOString()).toBe("2027-10-31T23:00:00.000Z");
    expect(localLabel(after, after)).toBe("00:00 CET");
    const usBack = zonedToUtc(2027, 11, 8, 16, 0, PACIFIC);
    expect(localLabel(usBack, usBack)).toBe("01:00 CET");
  });

  it("ambiguous Rome time (02:30 on 31 Oct 2027 happens twice) picks the earlier instant", () => {
    const d = zonedToUtc(2027, 10, 31, 2, 30, ROME);
    expect(d.toISOString()).toBe("2027-10-31T00:30:00.000Z"); // 02:30 CEST, not CET
  });

  it("handles UTC+8 and day overflow", () => {
    expect(zonedToUtc(2026, 12, 29, 8, 0, "Asia/Shanghai").toISOString()).toBe("2026-12-29T00:00:00.000Z");
    expect(zonedToUtc(2026, 12, 32, 0, 0, "UTC").toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("labels", () => {
  it("adds the weekday when the time is on another Rome day", () => {
    const now = new Date("2026-12-28T15:00:00Z");
    expect(localLabel(new Date("2026-12-28T20:00:00Z"), now)).toBe("21:00 CET");
    expect(localLabel(new Date("2026-12-29T00:00:00Z"), now)).toBe("Tue 01:00 CET");
  });
  it("formats durations", () => {
    expect(durationLabel(4 * 3600_000 + 32 * 60_000)).toBe("4h 32m");
    expect(durationLabel(12 * 60_000)).toBe("12m");
    expect(durationLabel(-5)).toBe("0m");
  });
  it("dateKey uses the requested zone", () => {
    const d = new Date("2026-12-28T05:00:00Z");
    expect(dateKey(d, PACIFIC)).toBe("2026-12-27");
    expect(dateKey(d, ROME)).toBe("2026-12-28");
  });
});

describe("quiet hours (Rome)", () => {
  it("default 00:00-08:00 in winter (CET)", () => {
    expect(inQuietHours(new Date("2026-12-28T22:59:00Z"), "00:00", "08:00")).toBe(false); // 23:59
    expect(inQuietHours(new Date("2026-12-28T23:00:00Z"), "00:00", "08:00")).toBe(true); // 00:00
    expect(inQuietHours(new Date("2026-12-29T06:59:00Z"), "00:00", "08:00")).toBe(true); // 07:59
    expect(inQuietHours(new Date("2026-12-29T07:00:00Z"), "00:00", "08:00")).toBe(false); // 08:00
  });
  it("default window in summer (CEST) shifts by one hour in UTC", () => {
    expect(inQuietHours(new Date("2027-07-01T05:59:00Z"), "00:00", "08:00")).toBe(true); // 07:59 CEST
    expect(inQuietHours(new Date("2027-07-01T06:00:00Z"), "00:00", "08:00")).toBe(false); // 08:00 CEST
  });
  it("on the EU spring-forward morning the window still ends at 08:00 local", () => {
    expect(inQuietHours(new Date("2027-03-28T05:59:00Z"), "00:00", "08:00")).toBe(true); // 07:59 CEST
    expect(inQuietHours(new Date("2027-03-28T06:00:00Z"), "00:00", "08:00")).toBe(false);
  });
  it("windows that cross midnight (23:00-07:00)", () => {
    expect(inQuietHours(new Date("2026-12-28T22:30:00Z"), "23:00", "07:00")).toBe(true); // 23:30
    expect(inQuietHours(new Date("2026-12-29T05:30:00Z"), "23:00", "07:00")).toBe(true); // 06:30
    expect(inQuietHours(new Date("2026-12-29T06:30:00Z"), "23:00", "07:00")).toBe(false); // 07:30
  });
  it("equal start and end disables quiet hours", () => {
    expect(inQuietHours(new Date("2026-12-29T02:00:00Z"), "00:00", "00:00")).toBe(false);
  });
});

describe("time-zone fast path matches Intl", () => {
  it("every hour 2007-2040, plus every minute around each change, for Rome, Pacific and Shanghai", async () => {
    const { intlWallTime, wallTime, ruleOffsetMinutes } = await import("../src/time");
    const bad: string[] = [];
    const check = (ms: number, tz: string) => {
      const d = new Date(ms);
      const a = wallTime(d, tz);
      const b = intlWallTime(d, tz);
      if (JSON.stringify(a) !== JSON.stringify(b))
        bad.push(`${tz} ${d.toISOString()} fast=${JSON.stringify(a)} intl=${JSON.stringify(b)}`);
    };
    for (const tz of ["Europe/Rome", "America/Los_Angeles", "Asia/Shanghai"]) {
      let prev = ruleOffsetMinutes(Date.UTC(2007, 0, 1), tz);
      for (let ms = Date.UTC(2007, 0, 1); ms < Date.UTC(2041, 0, 1) && bad.length < 5; ms += 3600_000) {
        check(ms, tz);
        const off = ruleOffsetMinutes(ms, tz);
        if (off !== prev) for (let m = ms - 2 * 3600_000; m <= ms + 3600_000; m += 60_000) check(m, tz);
        prev = off;
      }
    }
    expect(bad).toEqual([]);
  }, 60_000);
});
