import { describe, expect, it } from "vitest";
import type { Verdict } from "../src/classify";
import { decide, DEFAULT_DECIDE, type AlertRecord } from "../src/decide";
import type { Category } from "../src/types";

const v = (category: Category, over: Partial<Verdict> = {}): Verdict => ({
  key: "burn:2026-12-28",
  category,
  postId: "1",
  postIds: ["1"],
  announced_at: "2026-12-27T18:00:00.000Z",
  reset_at: "2026-12-28T20:00:00.000Z",
  deadline_at: "2026-12-29T00:00:00.000Z",
  precision: "by",
  phrase: 'said "by 4pm pst"',
  confidence: "high",
  stances: { "codex-reset": "upcoming", didreset: "upcoming" },
  reasons: [],
  text: "",
  url: null,
  ...over,
});

const run = (verdicts: Verdict[], records: Record<string, AlertRecord>, now: string) =>
  decide(verdicts, records, new Date(now), DEFAULT_DECIDE);

describe("burn alerts: send once, re-alert only on change or at the 4 h mark", () => {
  it("first BURN_WINDOW_OPEN is sent, the next identical poll is a duplicate", () => {
    const a = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
    expect(a.decisions[0].action).toBe("send_new");
    const b = run([v("BURN_WINDOW_OPEN")], a.records, "2026-12-28T10:01:00Z");
    expect(b.decisions[0].action).toBe("duplicate");
  });

  it("window -> short fuse re-alerts once (the 4 h mark), then stays quiet", () => {
    const a = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
    const b = run([v("BURN_NOW_SHORT_FUSE")], a.records, "2026-12-28T16:01:00Z");
    expect(b.decisions[0].action).toBe("send_4h_mark");
    const c = run([v("BURN_NOW_SHORT_FUSE")], b.records, "2026-12-28T16:02:00Z");
    expect(c.decisions[0].action).toBe("duplicate");
  });

  it("reset_at change re-alerts once only", () => {
    const a = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
    const b = run(
      [v("BURN_WINDOW_OPEN", { reset_at: "2026-12-28T18:00:00.000Z" })],
      a.records,
      "2026-12-28T10:05:00Z",
    );
    expect(b.decisions[0].action).toBe("send_reset_changed");
    expect(b.decisions[0].updated).toBe(true);
    const c = run(
      [v("BURN_WINDOW_OPEN", { reset_at: "2026-12-28T17:00:00.000Z" })],
      b.records,
      "2026-12-28T10:10:00Z",
    );
    expect(c.decisions[0].action).toBe("duplicate");
  });

  it("tiny reset_at jitter (<= 5 min) is not a change", () => {
    const a = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
    const b = run(
      [v("BURN_WINDOW_OPEN", { reset_at: "2026-12-28T20:04:00.000Z" })],
      a.records,
      "2026-12-28T10:05:00Z",
    );
    expect(b.decisions[0].action).toBe("duplicate");
  });

  it("a short fuse seen first is sent once at priority 5 and not repeated", () => {
    const a = run([v("BURN_NOW_SHORT_FUSE")], {}, "2026-12-28T17:00:00Z");
    expect(a.decisions[0].action).toBe("send_new");
    expect(run([v("BURN_NOW_SHORT_FUSE")], a.records, "2026-12-28T17:01:00Z").decisions[0].action).toBe(
      "duplicate",
    );
  });

  it.each([v("BURN_WINDOW_OPEN", { reset_at: "2026-12-28T21:00:00.000Z" }), v("BURN_NOW_SHORT_FUSE")])(
    "a stale $category cannot reopen a landed event",
    (stale) => {
      const window = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
      const landed = run([v("ALREADY_LANDED")], window.records, "2026-12-28T15:00:00Z");
      expect(landed.decisions[0].action).toBe("send_landed");
      const replay = run([stale], landed.records, "2026-12-28T16:01:00Z");
      expect(replay.decisions[0].action).toBe("duplicate");
      expect(replay.records).toEqual(landed.records);
      const nextDay = v("BURN_WINDOW_OPEN", { key: "burn:2026-12-29" });
      expect(run([nextDay], landed.records, "2026-12-28T16:01:00Z").decisions[0].action).toBe("send_new");
      expect(run([], landed.records, "2026-12-31T15:00:00Z").records).toEqual({});
    },
  );

  it("a stale time change cannot re-alert a short fuse after its landed notice", () => {
    const first = run([v("BURN_NOW_SHORT_FUSE")], {}, "2026-12-28T17:00:00Z");
    const landed = run([v("ALREADY_LANDED")], first.records, "2026-12-28T18:00:00Z");
    const changed = v("BURN_NOW_SHORT_FUSE", { reset_at: "2026-12-28T19:00:00.000Z" });
    expect(run([changed], landed.records, "2026-12-28T18:01:00Z").decisions[0].action).toBe("duplicate");
  });
});

describe("quiet hours (default 00:00-08:00 Rome)", () => {
  it("BURN_WINDOW_OPEN is deferred at night and delivered at 08:00 if still valid", () => {
    const night = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T02:00:00Z"); // 03:00 CET
    expect(night.decisions[0].action).toBe("deferred_quiet_hours");
    expect(night.records["burn:2026-12-28"]).toBeUndefined();
    const morning = run([v("BURN_WINDOW_OPEN")], night.records, "2026-12-28T07:00:00Z"); // 08:00 CET
    expect(morning.decisions[0].action).toBe("send_new");
  });

  it("if the event expired overnight nothing is sent in the morning", () => {
    const night = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T02:00:00Z");
    const morning = run([v("ALREADY_LANDED")], night.records, "2026-12-28T07:00:00Z");
    expect(morning.decisions[0].action).toBe("no_prior_burn");
  });

  it("BURN_NOW_SHORT_FUSE ignores quiet hours", () => {
    expect(run([v("BURN_NOW_SHORT_FUSE")], {}, "2026-12-28T02:00:00Z").decisions[0].action).toBe("send_new");
  });

  it("info pushes (landed, conflict, banked) also wait for the end of quiet hours", () => {
    const a = run([v("BURN_NOW_SHORT_FUSE")], {}, "2026-12-28T22:00:00Z"); // 23:00 CET
    const night = run([v("ALREADY_LANDED")], a.records, "2026-12-29T01:00:00Z"); // 02:00 CET
    expect(night.decisions[0].action).toBe("deferred_quiet_hours");
    expect(run([v("ALREADY_LANDED")], night.records, "2026-12-29T07:00:00Z").decisions[0].action).toBe(
      "send_landed",
    );
    expect(run([v("CONFLICT")], {}, "2026-12-29T01:00:00Z").decisions[0].action).toBe("deferred_quiet_hours");
    const b = run([v("BANKED_DO_NOT_BURN", { key: "banked:9" })], {}, "2026-12-29T01:00:00Z");
    expect(b.decisions[0].action).toBe("deferred_quiet_hours");
    expect(b.records["banked:9"]).toBeUndefined();
  });

  it("custom quiet hours are respected", () => {
    const r = decide([v("BURN_WINDOW_OPEN")], {}, new Date("2026-12-28T22:30:00Z"), {
      ...DEFAULT_DECIDE,
      quietStart: "23:00",
      quietEnd: "07:00",
    });
    expect(r.decisions[0].action).toBe("deferred_quiet_hours");
  });
});

describe("info pushes", () => {
  it("ALREADY_LANDED is sent once, only if a burn alert was sent before", () => {
    expect(run([v("ALREADY_LANDED")], {}, "2026-12-28T21:00:00Z").decisions[0].action).toBe("no_prior_burn");
    const a = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
    const b = run([v("ALREADY_LANDED")], a.records, "2026-12-28T21:00:00Z");
    expect(b.decisions[0].action).toBe("send_landed");
    expect(run([v("ALREADY_LANDED")], b.records, "2026-12-28T21:01:00Z").decisions[0].action).toBe(
      "duplicate",
    );
  });

  it("CONFLICT is sent once", () => {
    const a = run([v("CONFLICT")], {}, "2026-12-28T10:00:00Z");
    expect(a.decisions[0].action).toBe("send_conflict");
    expect(run([v("CONFLICT")], a.records, "2026-12-28T10:01:00Z").decisions[0].action).toBe("duplicate");
  });

  it("a conflict that resolves into agreement still gets its burn alert", () => {
    const a = run([v("CONFLICT")], {}, "2026-12-28T10:00:00Z");
    expect(run([v("BURN_WINDOW_OPEN")], a.records, "2026-12-28T10:05:00Z").decisions[0].action).toBe(
      "send_new",
    );
  });

  it("BANKED is sent once, with a 12 h cooldown across banked posts", () => {
    const b1 = v("BANKED_DO_NOT_BURN", { key: "banked:1" });
    const b2 = v("BANKED_DO_NOT_BURN", { key: "banked:2" });
    const a = run([b1], {}, "2026-12-28T10:00:00Z");
    expect(a.decisions[0].action).toBe("send_banked");
    expect(run([b1], a.records, "2026-12-28T10:01:00Z").decisions[0].action).toBe("duplicate");
    expect(run([b2], a.records, "2026-12-28T12:00:00Z").decisions[0].action).toBe("banked_cooldown");
    expect(run([b2], a.records, "2026-12-29T07:00:01Z").decisions[0].action).toBe("send_banked");
  });

  it("a banked post suppressed by the cooldown does not extend the cooldown", () => {
    const a = run([v("BANKED_DO_NOT_BURN", { key: "banked:1" })], {}, "2026-12-28T10:00:00Z");
    const b = run([v("BANKED_DO_NOT_BURN", { key: "banked:2" })], a.records, "2026-12-28T21:00:00Z"); // suppressed
    expect(b.records["banked:2"].suppressed).toBe(true);
    const c = run([v("BANKED_DO_NOT_BURN", { key: "banked:3" })], b.records, "2026-12-29T07:30:00Z"); // 21.5 h after the real push
    expect(c.decisions[0].action).toBe("send_banked");
  });

  it("TEASE / OUTAGE / IGNORE are log-only", () => {
    for (const c of ["TEASE_WATCH", "OUTAGE_NOT_LIMIT", "IGNORE"] as Category[]) {
      expect(run([v(c, { key: `x:${c}` })], {}, "2026-12-28T10:00:00Z").decisions[0].send).toBe(false);
    }
  });
});

describe("72 h dedup window", () => {
  it("records expire 72 h after the last push", () => {
    const a = run([v("BURN_WINDOW_OPEN")], {}, "2026-12-28T10:00:00Z");
    expect(run([], a.records, "2026-12-31T09:59:00Z").records["burn:2026-12-28"]).toBeDefined();
    expect(run([], a.records, "2026-12-31T10:00:01Z").records["burn:2026-12-28"]).toBeUndefined();
  });
});
