// Adapted tracker data and short example phrases. See test/fixtures/README.md.

import { describe, expect, it } from "vitest";
import { classify } from "../src/classify";
import type { Env } from "../src/config";
import type { PushMessage } from "../src/format";
import { runPoll } from "../src/poll";
import { normalizeCodexReset } from "../src/sources/codexReset";
import { normalizeDidResetCsv, normalizeDidResetJson } from "../src/sources/didReset";
import { FakeKV, loadFixture, loadText, replayAt, T } from "./helpers";

const at = (iso: string) => {
  const now = T(iso);
  const { cr, dr } = replayAt(now);
  return classify([cr, dr], now);
};
const byKey = (vs: ReturnType<typeof at>, key: string) => vs.find((v) => v.key === key);

describe("fixtures parse with the documented fields", () => {
  it("codex-reset feed + forecast", () => {
    const s = normalizeCodexReset(
      loadFixture("codex-reset-feed.json"),
      loadFixture("codex-reset-forecast.json"),
      T("2026-12-28T15:20:00Z"),
    );
    expect(s.ok).toBe(true);
    expect(s.events.filter((e) => e.role === "post")).toHaveLength(12);
    expect(s.lastResetAt).toBe("2026-12-28T00:02:32.000Z");
    expect(s.watch).toBeNull(); // latest_alert is a confirmed Reset, not a Watch
  });
  it("codex-reset feed alone (production path) gives the same last landing and no Watch", () => {
    const s = normalizeCodexReset(loadFixture("codex-reset-feed.json"), null, T("2026-12-28T15:20:00Z"));
    expect(s.lastResetAt).toBe("2026-12-28T00:02:32.000Z");
    expect(s.watch).toBeNull();
  });
  it("didreset JSON and its CSV fallback carry the same rows", () => {
    const j = normalizeDidResetJson(loadFixture("didreset-timeline.json"), T("2026-12-28T15:20:00Z"));
    const c = normalizeDidResetCsv(loadText("didreset-timeline.csv"), T("2026-12-28T15:20:00Z"));
    expect(j.events.length).toBe(99);
    expect(c.events.length).toBe(99);
    expect(c.events.map((e) => `${e.id}:${e.kind}`)).toEqual(j.events.map((e) => `${e.id}:${e.kind}`));
  });
  it("post times come from the post id, not the tracker's (sometimes later) date", () => {
    const s = normalizeCodexReset(loadFixture("codex-reset-feed.json"), null, T("2026-12-28T15:20:00Z"));
    const row = s.events.find((e) => e.role === "row" && e.id === "2136995950824673692");
    expect(row?.announced_at).toBe("2026-12-27T01:21:52.798Z"); // the row says 2026-12-28T00:02:32 (observed landing)
  });
});

describe("global reset pre-announced on 1 Oct 2026 (didreset only, explicit)", () => {
  it("03:00 UTC: window open, reset at 19:00 CEST (the stated 10am PDT)", () => {
    const v = byKey(at("2026-10-02T03:00:00Z"), "burn:2026-10-02");
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.reset_at).toBe("2026-10-02T17:00:00.000Z");
    expect(v?.stances).toEqual({ "codex-reset": "absent", didreset: "upcoming" });
  });
  it("13:30 UTC: short fuse", () =>
    expect(byKey(at("2026-10-02T13:30:00Z"), "burn:2026-10-02")?.category).toBe("BURN_NOW_SHORT_FUSE"));
  it("17:30 UTC: deadline passed, landing not yet seen -> presumed landed, no burn", () =>
    expect(byKey(at("2026-10-02T17:30:00Z"), "burn:2026-10-02")?.category).toBe("ALREADY_LANDED"));
  it("21:30 UTC: landed ('Reset all propagated' at 21:18)", () =>
    expect(byKey(at("2026-10-02T21:30:00Z"), "burn:2026-10-02")?.category).toBe("ALREADY_LANDED"));
});

describe("global reset pre-announced on 30 Nov 2026 (both sources agree)", () => {
  it("12:00 UTC: window open with high confidence", () => {
    const v = byKey(at("2026-12-01T12:00:00Z"), "burn:2026-12-01");
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.confidence).toBe("high");
    expect(v?.deadline_at).toBe("2026-12-02T00:00:00.000Z");
  });
  it("20:30 UTC: short fuse", () =>
    expect(byKey(at("2026-12-01T20:30:00Z"), "burn:2026-12-01")?.category).toBe("BURN_NOW_SHORT_FUSE"));
  it("2 Dec 05:00 UTC: landed, and the next 'tomorrow… by EOD' reset is open", () => {
    const vs = at("2026-12-02T05:00:00Z");
    expect(byKey(vs, "burn:2026-12-01")?.category).toBe("ALREADY_LANDED");
    const next = byKey(vs, "burn:2026-12-02");
    expect(next?.category).toBe("BURN_WINDOW_OPEN");
    expect(next?.precision).toBe("eod");
  });
});

describe("pre-announced reset on 18 Dec 2026 (codex-reset only; didreset had stopped updating)", () => {
  it("06:30 UTC: window open, earliest 21:00 CET, deadline 01:00 CET", () => {
    const v = byKey(at("2026-12-19T06:30:00Z"), "burn:2026-12-19");
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.reset_at).toBe("2026-12-19T20:00:00.000Z");
    expect(v?.deadline_at).toBe("2026-12-20T00:00:00.000Z");
  });
  it("22:30 UTC: landed ('Back to 100%' at 22:21)", () =>
    expect(byKey(at("2026-12-19T22:30:00Z"), "burn:2026-12-19")?.category).toBe("ALREADY_LANDED"));
});

describe("31 May 2026: a completion post must not look like an announcement", () => {
  it("no burn at 15:26 UTC, one minute after the post", () => {
    const vs = at("2026-05-31T15:26:00Z");
    expect(vs.some((v) => v.category.startsWith("BURN_") || v.category === "CONFLICT")).toBe(false);
  });
});

describe("hourly replay against known announcement IDs", () => {
  // Walk every hour from 1 Jun to 28 Dec 2026; every BURN must point at a real
  // announcement that later landed (known list below), never at anything else.
  it("every hour Jun-Dec 2026: BURN_* comes only from the 13 expected announcements", () => {
    // IDs were selected from the historical announcements before adapting the text.
    const VERIFIED = [
      "2070653282440405046",
      "2075330198887940337",
      "2079609157934886975",
      "2105843926221660585",
      "2109812360596865224",
      "2113492502355562875",
      "2115273253711409208",
      "2127647342405054646",
      "2127987172976529572",
      "2134162240869916889",
      "2136547424890200433",
      "2136595292728484104",
      "2136995950824673692",
    ];
    const seen = new Set<string>();
    for (
      let t = T("2026-06-01T00:00:00Z").getTime();
      t <= T("2026-12-28T15:00:00Z").getTime();
      t += 3600_000
    ) {
      for (const v of at(new Date(t).toISOString())) {
        if (v.category.startsWith("BURN_")) for (const id of v.postIds ?? [v.postId!]) seen.add(id);
      }
    }
    expect([...seen].sort()).toEqual([...VERIFIED].sort());
  }, 120_000);
});

describe("banked resets", () => {
  it("12 Nov 2026: banked reset activated -> BANKED_DO_NOT_BURN, no burn", () => {
    const vs = at("2026-11-12T22:10:00Z");
    expect(byKey(vs, "banked:2120999993079451919")?.category).toBe("BANKED_DO_NOT_BURN");
    expect(vs.some((v) => v.category.startsWith("BURN_"))).toBe(false);
  });
  it("26 Nov 2026: billing-mistake banked reset -> BANKED_DO_NOT_BURN, both sources agree", () => {
    const v = byKey(at("2026-11-26T03:00:00Z"), "banked:2125784147889393806");
    expect(v?.category).toBe("BANKED_DO_NOT_BURN");
    expect(v?.confidence).toBe("high");
  });
});

describe("the end of the replay (28 Dec 2026 15:30 UTC)", () => {
  it("no false alarm: every recent announcement is already landed", () => {
    const vs = at("2026-12-28T15:30:00Z");
    expect(vs.some((v) => v.category.startsWith("BURN_") || v.category === "CONFLICT")).toBe(false);
    expect(byKey(vs, "burn:2026-12-27")?.category).toBe("ALREADY_LANDED");
    expect(vs.find((v) => v.postId === "2136713824992731588")?.category).toBe("TEASE_WATCH"); // "How about I reset every single day"
  });
});

describe("end-to-end replay of 19 Dec 2026, polling every 5 minutes", () => {
  it("sends exactly: window at 08:00 CET (after quiet hours), short fuse once under 4 h, landed when codex-reset saw it (21:56 UTC)", async () => {
    const kv = new FakeKV();
    const env = { RADAR_KV: kv as unknown as KVNamespace } as Env;
    const sent: Array<{ at: string; msg: PushMessage }> = [];
    let clock = "";
    const sender = async (msg: PushMessage) => {
      sent.push({ at: clock, msg });
      return { ok: true, status: 200 };
    };
    for (
      let t = T("2026-12-19T05:00:00Z").getTime();
      t <= T("2026-12-19T23:00:00Z").getTime();
      t += 5 * 60_000
    ) {
      const now = new Date(t);
      clock = now.toISOString();
      const { cr, dr } = replayAt(now);
      await runPoll({ env, now, sender, snapshots: [cr, dr] });
    }
    const burnish = sent.filter((s) => !/^Radar/.test(s.msg.title));
    expect(burnish.map((s) => `${s.at.slice(11, 16)} p${s.msg.priority} ${s.msg.title}`)).toEqual([
      "07:00 p3 Reset announced · From 21:00 CET (13h 0m left)",
      "16:05 p5 Reset soon · From 21:00 CET (3h 55m left)",
      "22:00 p2 Reset reported",
    ]);
    // Heartbeat goes out at 09:00 Rome (08:00 UTC) on the second day only; day one is skipped.
    expect(sent.filter((s) => /^Radar OK/.test(s.msg.title))).toHaveLength(0);
    expect(kv.puts).toBeLessThanOrEqual(120); // 217 polls over 18 h: ~1 soft write per 10 min + a few alert writes
  });
});
