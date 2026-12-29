import { describe, expect, it } from "vitest";
import { classify } from "../src/classify";
import { normalizeCodexReset } from "../src/sources/codexReset";
import { drSnap, idAt, T } from "./helpers";

const now = T("2026-12-28T10:00:00Z");
const id = idAt("2026-12-28T09:00:00Z");
const target = "2026-12-28T23:00:00Z";
const start = "2026-12-28T20:00:00Z";
const later = "2026-12-29T01:00:00Z";
const beforePost = "2026-12-28T08:00:00Z";
const independent = drSnap({
  now,
  events: [{ id, kind: "tease", summary: "Global reset at 9am PST today" }],
});

function snapshot(window: Record<string, unknown>) {
  return normalizeCodexReset(
    { tweets: [{ id, text: "Reset incoming" }], events: [], signal: { id, window } },
    null,
    now,
  );
}

describe("codex-reset Watch times", () => {
  it.each([
    { target_at: "invalid" },
    { target_at: ["2026-12-28T23:00:00Z"] },
    { target_at: "2027-02-29T12:00:00Z" },
    { target_at: "2027-01-03" },
    { target_at: beforePost },
    { start_at: "invalid", target_at: target },
    { start_at: later, target_at: target },
    { target_at: later, end_at: target },
    { start_at: later, end_at: target },
  ])("ignores an unusable window %j without losing a valid alert", (window) => {
    const cr = snapshot(window);
    expect(classify([cr, independent], now)).toContainEqual(
      expect.objectContaining({ category: "BURN_WINDOW_OPEN", deadline_at: "2026-12-28T17:00:00.000Z" }),
    );
    expect(classify([cr], now).map((v) => v.category)).toEqual(["IGNORE"]);
  });

  it.each([{ target_at: "invalid" }, { start_at: later, target_at: target }])(
    "does not let a broken Watch %j override a contradictory source label",
    (window) => {
      const cr = normalizeCodexReset(
        { tweets: [], events: [{ id, group: "boost" }], signal: { id, window } },
        null,
        now,
      );
      expect(classify([cr, independent], now)[0].category).toBe("CONFLICT");
    },
  );

  it("keeps a genuinely untimed Watch as a hint", () => {
    expect(classify([snapshot({})], now)[0].category).toBe("TEASE_WATCH");
  });

  it("allows a start before publication and a deadline that expired after publication", () => {
    const active = snapshot({ start_at: beforePost, target_at: target });
    expect(classify([active], now)[0]).toMatchObject({
      category: "BURN_NOW_SHORT_FUSE",
      reset_at: "2026-12-28T09:00:00.000Z",
    });
    const expired = snapshot({ start_at: beforePost, target_at: "2026-12-28T09:30:00Z" });
    expect(classify([expired], now)[0].category).toBe("ALREADY_LANDED");
  });

  it("also validates the forecast and official-signal paths", () => {
    const bad = {
      id,
      url: `https://x.com/thsottiaux/status/${id}`,
      kind: "watch",
      state: "active",
      window: { target_at: "oops" },
    };
    for (const forecast of [{ latest_alert: bad }, { official_signal: bad }]) {
      const cr = normalizeCodexReset({ tweets: [{ id, text: "Reset incoming" }], events: [] }, forecast, now);
      expect(classify([cr], now).map((v) => v.category)).toEqual(["IGNORE"]);
    }
  });

  it.each([
    [{ start_at: start, target_at: target, end_at: later }, start],
    [{ start_at: "2026-12-28T21:00:00+01:00", end_at: target }, start],
    [{ target_at: "2026-12-28T23:00:00.000Z" }, "2026-12-28T19:00:00Z"],
  ] as const)("keeps a valid full or partial window %j", (window, earliest) => {
    expect(classify([snapshot(window)], now)[0]).toMatchObject({
      category: "BURN_WINDOW_OPEN",
      deadline_at: T(target).toISOString(),
      reset_at: T(earliest).toISOString(),
    });
  });
});
