import { describe, expect, it } from "vitest";
import { analyzeText } from "../src/parse";

const at = (iso: string) => new Date(iso);
const iso = (d: Date | undefined) => d?.toISOString();

describe("parse: announcements and relative deadlines", () => {
  it('"Reset landing tomorrow by 4pm PST" (posted Dec 18 21:41 PST)', () => {
    const a = analyzeText(
      "Heads up. Reset landing tomorrow by 4pm PST. See https://example.com/update",
      at("2026-12-19T05:41:43Z"),
    );
    expect(a.regularReset).toBe(true);
    expect(a.future?.precision).toBe("by");
    expect(iso(a.future?.deadline)).toBe("2026-12-20T00:00:00.000Z");
    expect(iso(a.future?.earliest)).toBe("2026-12-19T20:00:00.000Z"); // 4 h lead
    expect(a.future?.hasClock).toBe(true);
  });

  it('"Global reset tomorrow around 4pm PST" (around = 1 h buffer)', () => {
    const a = analyzeText("Global reset tomorrow around 4pm PST. Thanks.", at("2026-12-01T06:13:50Z"));
    expect(a.globalWords).toBe(true);
    expect(a.future?.precision).toBe("around");
    expect(iso(a.future?.deadline)).toBe("2026-12-02T00:00:00.000Z");
    expect(iso(a.future?.earliest)).toBe("2026-12-01T23:00:00.000Z");
  });

  it('"landing tomorrow 10am PST" in summer = 10am PDT (exact: counts down to the stated time)', () => {
    const a = analyzeText(
      "Global reset landing tomorrow 10am PST for all paid ChatGPT accounts.",
      at("2026-10-02T02:14:51Z"),
    );
    expect(a.future?.precision).toBe("exact");
    expect(iso(a.future?.deadline)).toBe("2026-10-02T17:00:00.000Z");
    expect(iso(a.future?.earliest)).toBe("2026-10-02T17:00:00.000Z");
  });

  it('"Reset lands before 1pm PST today": earliest is clamped to the post time', () => {
    const post = at("2026-12-25T19:39:35Z"); // 11:39 PST
    const a = analyzeText("Reset lands before 1pm PST today. Hope you have a fabulous day.", post);
    expect(iso(a.future?.deadline)).toBe("2026-12-25T21:00:00.000Z");
    expect(iso(a.future?.earliest)).toBe(post.toISOString());
  });

  it("completion + new announcement in one post: only the future sentence counts", () => {
    const a = analyzeText(
      "Plus reset was delayed, now done. Tomorrow there is another one. Lands by 4pm PST.",
      at("2026-12-27T01:21:52Z"), // Dec 26 17:21 PST
    );
    expect(a.completion).toBe(true);
    expect(iso(a.future?.deadline)).toBe("2026-12-28T00:00:00.000Z"); // Dec 27 4pm PST
    expect(a.planOnly).toBeNull(); // "Plus reset got stuck" is not a plan limit
  });

  it('"Tomorrow, we reset again… by EOD": end of day PT, earliest 08:00 PT', () => {
    const a = analyzeText(
      "All done. Tomorrow, we reset again. It will be by EOD.",
      at("2026-12-02T04:44:12Z"),
    );
    expect(a.completion).toBe(true);
    expect(a.future?.precision).toBe("eod");
    expect(a.future?.hasClock).toBe(false);
    expect(iso(a.future?.deadline)).toBe("2026-12-03T07:59:00.000Z");
    expect(iso(a.future?.earliest)).toBe("2026-12-02T16:00:00.000Z");
  });

  it('"Lands by midnight PST." = 00:00 the next day, a "by" deadline', () => {
    const a = analyzeText("Lands by midnight PST.", at("2026-10-25T03:40:04Z")); // Oct 24 20:40 PDT
    expect(a.future?.precision).toBe("by");
    expect(iso(a.future?.deadline)).toBe("2026-10-25T07:00:00.000Z");
  });

  it('a bare reply "By midnight PST" (no word about a reset) gives no deadline', () => {
    expect(analyzeText("By midnight PST", at("2026-10-25T03:40:04Z")).future).toBeNull();
  });

  it('"within the next 2 hours" and "within the hour"', () => {
    const post = at("2026-10-15T04:00:00Z");
    const a = analyzeText("Global reset landing within the next 2 hours", post);
    expect(a.future?.precision).toBe("within");
    expect(iso(a.future?.deadline)).toBe("2026-10-15T06:00:00.000Z");
    expect(iso(a.future?.earliest)).toBe(post.toISOString());
    expect(iso(analyzeText("Full reset within the hour", post).future?.deadline)).toBe(
      "2026-10-15T05:00:00.000Z",
    );
  });

  it('"it\'s reset day today" (no clock): end of day, not explicit', () => {
    const a = analyzeText(
      "Day 17/ Bet you thought we forgot, but no, it's reset day today.",
      at("2026-10-22T17:10:01Z"),
    );
    expect(a.future?.precision).toBe("day");
    expect(a.future?.hasClock).toBe(false);
    expect(iso(a.future?.deadline)).toBe("2026-10-23T06:59:00.000Z");
  });

  it("weekday: 'reset on Tuesday' resolves to the next Tuesday", () => {
    const a = analyzeText("Next reset on Tuesday at 9am PT", at("2026-12-26T18:00:00Z")); // Saturday
    expect(iso(a.future?.deadline)).toBe("2026-12-29T17:00:00.000Z");
  });

  it("other zones: UTC, UTC+8 and an unzoned time (assumed PT)", () => {
    const post = at("2026-12-28T10:00:00Z");
    expect(iso(analyzeText("Reset at 17:00 UTC today", post).future?.deadline)).toBe(
      "2026-12-28T17:00:00.000Z",
    );
    expect(iso(analyzeText("Reset tomorrow 8am UTC+8", post).future?.deadline)).toBe(
      "2026-12-29T00:00:00.000Z",
    );
    const pt = analyzeText("Reset lands by 4pm today", post);
    expect(pt.future?.tzAssumed).toBe(true);
    expect(iso(pt.future?.deadline)).toBe("2026-12-29T00:00:00.000Z");
  });
});

describe("parse: things that must NOT create a deadline", () => {
  it("a completion post with a stray 'today'", () => {
    const a = analyzeText(
      "Codex usage limits have been reset. All accounts are back to 100%. Enjoy the rest of today.",
      at("2026-05-31T15:25:06Z"),
    );
    expect(a.completion).toBe(true);
    expect(a.future).toBeNull();
  });
  it("time words in a sentence that is not about a reset", () => {
    expect(
      analyzeText("We expect the incident to be resolved by 4pm PT.", at("2026-12-28T10:00:00Z")).future,
    ).toBeNull();
  });
  it("hedged wording is flagged", () => {
    expect(analyzeText("Maybe a reset around 4pm PT", at("2026-12-28T10:00:00Z")).hedged).toBe(true);
    expect(analyzeText("Global reset tomorrow by 4pm PST", at("2026-12-28T10:00:00Z")).hedged).toBe(false);
  });
  it("tracker summaries of past events", () => {
    const post = at("2026-10-17T16:21:13Z");
    expect(
      analyzeText("The global reset promised by EOD PST landed at 20:41 UTC on our checks.", post).future,
    ).toBeNull();
    expect(
      analyzeText(
        "At the event (10:00 PT), a usage reset was announced on stage. Operator confirmed it landed.",
        post,
      ).future,
    ).toBeNull();
  });
  it("completion posts", () => {
    const a = analyzeText(
      "The button was pressed at 4pm PST today. It takes 15 minutes to finish.",
      at("2026-12-28T00:04:56Z"),
    );
    expect(a.future).toBeNull();
    expect(a.completion).toBe(true);
    expect(
      analyzeText("Back to 100%. What will you do this weekend?", at("2026-12-19T22:21:11Z")).completion,
    ).toBe(true);
  });
  it("numbers that are not times", () => {
    expect(
      analyzeText("Model 6.3. Banked 2/2. Day 13/ Limit reset", at("2026-12-12T04:00:00Z")).future,
    ).toBeNull();
  });
  it("teases", () => {
    const a = analyzeText("How about I reset every single day for a few days.", at("2026-12-26T06:40:48Z"));
    expect(a.future).toBeNull();
    expect(a.tease).toBe(true);
    expect(analyzeText("More resets coming next week", at("2026-09-26T21:41:35Z")).future).toBeNull();
  });
});

describe("parse: banked, global, plan, outage", () => {
  it("banked-only posts give no regular-reset deadline", () => {
    const a = analyzeText("Banked reset arriving by 8pm PST for paid users.", at("2026-08-21T23:40:34Z"));
    expect(a.banked).toBe(true);
    expect(a.regularReset).toBe(false);
    expect(a.future).toBeNull();
  });
  it("a post with both a full reset and a banked one keeps the regular reset", () => {
    const a = analyzeText(
      "Full reset within the hour plus one additional banked reset",
      at("2026-06-29T23:39:41Z"),
    );
    expect(a.banked).toBe(true);
    expect(a.regularReset).toBe(true);
    expect(a.future?.precision).toBe("within");
  });
  it("plan-limited wording", () => {
    expect(
      analyzeText("Reset tomorrow at 9am PT, only for Business", at("2026-12-28T10:00:00Z")).planOnly,
    ).toBe("business");
    expect(
      analyzeText("Reset for all Plus, Pro and Business users at 9am PT", at("2026-12-28T10:00:00Z"))
        .planOnly,
    ).toBeNull();
  });
  it("outage wording", () => {
    expect(
      analyzeText("We are investigating elevated errors in Codex.", at("2026-12-28T10:00:00Z")).outage,
    ).toBe(true);
  });
});

describe("parse: round-2 review cases", () => {
  const post = at("2026-12-28T09:00:00Z");
  it('"may land" / "could slip" are hedges', () => {
    expect(analyzeText("Global reset may land around 4pm PST today.", post).hedged).toBe(true);
    expect(analyzeText("Global reset today at 4pm PST, could slip a bit.", post).hedged).toBe(true);
  });
  it('"May the tokens be with you" is not a hedge', () => {
    expect(analyzeText("Global reset today at 4pm PST. May the tokens be with you.", post).hedged).toBe(
      false,
    );
  });
  it("a time in an unrelated next sentence is not taken as the reset time", () => {
    const a = analyzeText("Another reset coming. Office hours at 4pm PST.", post);
    expect(a.future?.hasClock ?? false).toBe(false);
  });
  it('a timing follow-up sentence still counts ("Propagating in the next hour")', () => {
    const a = analyzeText("Enjoy a full reset of your usage limits. Propagating in the next hour.", post);
    expect(a.future?.precision).toBe("within");
  });
});
