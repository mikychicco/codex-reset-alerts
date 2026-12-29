import { describe, expect, it } from "vitest";
import { formatAlert } from "../src/format";
import { sampleVerdict } from "../src/index";
import { HOUR } from "../src/time";

const now = new Date("2026-12-28T15:00:00Z"); // 16:00 CET
const lines = (m: { title: string; message: string }) => [m.title, ...m.message.split("\n")];

describe("alert format", () => {
  for (const type of ["short", "window", "banked", "landed", "conflict"]) {
    it(`${type}: at most 4 lines, links on line 4`, () => {
      const m = formatAlert(sampleVerdict(type, now), now);
      const l = lines(m);
      expect(l.length).toBeLessThanOrEqual(4);
      expect(l[3]).toBe("codex-reset.com | didreset.com/codex | x.com/thsottiaux");
      expect(l[2]).toMatch(/^codex-reset .* · (high|medium|low) confidence$/);
    });
  }

  it("short fuse: priority 5, line 1 = category + reset time in CET + time left", () => {
    const m = formatAlert(sampleVerdict("short", now), now);
    expect(m.priority).toBe(5);
    expect(m.title).toBe("Reset soon · From 18:30 CET (2h 30m left)");
    expect(m.message.split("\n")[0]).toMatch(/^Estimated start\. The announced target is 22:30 CET\./);
    expect(m.message).toMatch(/Check your remaining quota in Codex/);
  });

  it("window: priority 3; banked/landed/conflict: priority 2", () => {
    expect(formatAlert(sampleVerdict("window", now), now).priority).toBe(3);
    expect(formatAlert(sampleVerdict("banked", now), now).priority).toBe(2);
    expect(formatAlert(sampleVerdict("landed", now), now).priority).toBe(2);
    expect(formatAlert(sampleVerdict("conflict", now), now).priority).toBe(2);
  });

  it("info texts", () => {
    expect(formatAlert(sampleVerdict("banked", now), now).message).toMatch(/^A banked reset waits/);
    expect(formatAlert(sampleVerdict("landed", now), now).message).toMatch(/^A tracker reported the reset/);
    expect(formatAlert(sampleVerdict("conflict", now), now).message).toMatch(/^The reports disagree/);
  });

  it("past the earliest time: 'By <deadline>'", () => {
    const v = {
      ...sampleVerdict("short", now),
      reset_at: new Date(now.getTime() - HOUR).toISOString(),
      deadline_at: new Date(now.getTime() + HOUR).toISOString(),
    };
    expect(formatAlert(v, now).title).toBe("Reset soon · By 17:00 CET (1h 0m left)");
  });

  it("summer time shows CEST", () => {
    const summer = new Date("2027-07-01T10:00:00Z");
    expect(formatAlert(sampleVerdict("short", summer), summer).title).toMatch(/CEST/);
  });

  it("has three link buttons and opens the X post on tap", () => {
    const m = formatAlert(sampleVerdict("window", now), now);
    expect(m.actions.map((a) => a.label)).toEqual(["codex-reset", "didreset", "X post"]);
    expect(m.click).toMatch(/^https:\/\/x\.com\/thsottiaux\/status\//);
  });
});
