import { describe, expect, it } from "vitest";
import { classify, didresetLagging } from "../src/classify";
import { normalizeCodexReset } from "../src/sources/codexReset";
import { crSnap, down, drSnap, idAt, T } from "./helpers";

// A pre-announcement posted Sun 27 Dec 2026 18:00 UTC (10:00 PST):
// "Global reset tomorrow by 4pm PST" -> deadline Tue 29 Dec 00:00 UTC (01:00 CET),
// earliest plausible = deadline - 4 h = 28 Dec 20:00 UTC (21:00 CET).
const POST = idAt("2026-12-27T18:00:00Z");
const TEXT = "Global reset tomorrow by 4pm PST. Enjoy.";
const DEADLINE = "2026-12-29T00:00:00.000Z";
const EARLIEST = "2026-12-28T20:00:00.000Z";

const burn = (vs: ReturnType<typeof classify>) => vs.find((v) => v.key.startsWith("burn:"));

describe("BURN_* categories", () => {
  it("BURN_WINDOW_OPEN when both sources agree and >= 4 h are left", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: TEXT }] }),
          drSnap({ now, events: [{ id: POST, kind: "tease", summary: TEXT }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.confidence).toBe("high");
    expect(v?.reset_at).toBe(EARLIEST);
    expect(v?.deadline_at).toBe(DEADLINE);
    expect(v?.key).toBe("burn:2026-12-28");
  });

  it("BURN_NOW_SHORT_FUSE when < 4 h are left before the earliest plausible time", () => {
    const now = T("2026-12-28T16:30:00Z"); // 3.5 h before 20:00 UTC
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: TEXT }] }),
          drSnap({ now, events: [{ id: POST, kind: "tease", summary: TEXT }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_NOW_SHORT_FUSE");
  });

  it("stays BURN_NOW between the earliest time and the deadline (may land any minute)", () => {
    const now = T("2026-12-28T22:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: TEXT }] }),
          drSnap({ now, events: [{ id: POST, kind: "tease", summary: TEXT }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_NOW_SHORT_FUSE");
  });

  it("single source is enough when it is explicit (clock time + global) and the other is silent", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify([crSnap({ now, tweets: [{ id: POST, text: TEXT }] }), drSnap({ now, events: [] })], now),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.confidence).toBe("medium");
    expect(v?.stances).toEqual({ "codex-reset": "upcoming", didreset: "absent" });
  });

  it("single explicit source also works when the other source is down", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [down("codex-reset", now), drSnap({ now, events: [{ id: POST, kind: "tease", summary: TEXT }] })],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.stances["codex-reset"]).toBe("down");
  });

  it("uses the codex-reset Watch window when the post has no parseable time", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({
            now,
            tweets: [{ id, text: "Reset incoming, you know when" }],
            watch: { postId: id, target_at: "2026-12-28T23:00:00Z", start_at: "2026-12-28T20:00:00Z" },
          }),
          drSnap({ now, events: [{ id, kind: "tease", summary: "Reset incoming" }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.reset_at).toBe("2026-12-28T20:00:00.000Z");
  });

  it("several posts about the same day merge into one event with the earliest time", () => {
    const now = T("2026-12-28T10:00:00Z");
    const second = idAt("2026-12-28T08:00:00Z");
    const vs = classify(
      [
        crSnap({
          now,
          tweets: [
            { id: POST, text: TEXT },
            { id: second, text: "Update: reset lands at 1pm PST today" },
          ],
        }),
        drSnap({ now, events: [{ id: POST, kind: "tease", summary: TEXT }] }),
      ],
      now,
    );
    const burns = vs.filter((v) => v.key.startsWith("burn:"));
    expect(burns).toHaveLength(1);
    expect(burns[0].postIds.sort()).toEqual([POST, second].sort());
    expect(burns[0].reset_at).toBe(EARLIEST); // min(20:00 from "by 4pm", 21:00 from "at 1pm")
  });
});

describe("no burn without enough evidence", () => {
  it("hedged single-source wording ('Maybe a reset around 4pm PT') stays TEASE_WATCH", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const v = burn(
      classify(
        [crSnap({ now, tweets: [{ id, text: "Maybe a reset around 4pm PT" }] }), drSnap({ now })],
        now,
      ),
    );
    expect(v?.category).toBe("TEASE_WATCH");
  });

  it("CONFLICT when the two sources' texts give times more than 3 h apart", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: "Global reset tomorrow at 10am PST" }] }),
          drSnap({ now, events: [{ id: POST, kind: "tease", summary: "Global reset tomorrow at 4pm PST" }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("CONFLICT");
  });

  it("CONFLICT when two exact times are 2 h apart (1 h tolerance for precise times)", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: "Global reset tomorrow at 10am PST" }] }),
          drSnap({
            now,
            events: [{ id: POST, kind: "tease", summary: "Global reset tomorrow at 12pm PST" }],
          }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("CONFLICT");
  });

  it("a conflicting post gives exactly one verdict (no extra BANKED push)", () => {
    const now = T("2026-12-28T10:00:00Z");
    const vs = classify(
      [
        crSnap({ now, tweets: [{ id: POST, text: TEXT }] }),
        drSnap({ now, events: [{ id: POST, kind: "banked", summary: TEXT }] }),
      ],
      now,
    );
    expect(vs.filter((v) => v.postId === POST && v.category !== "IGNORE").map((v) => v.category)).toEqual([
      "CONFLICT",
    ]);
  });

  it("a conflict outranks a burn for the same day", () => {
    const now = T("2026-12-28T10:00:00Z");
    const other = idAt("2026-12-28T08:00:00Z");
    const vs = classify(
      [
        crSnap({
          now,
          tweets: [
            { id: POST, text: TEXT },
            { id: other, text: "Global reset today by 4pm PST" },
          ],
        }),
        drSnap({
          now,
          events: [
            { id: POST, kind: "tease", summary: TEXT },
            { id: other, kind: "banked", summary: "x" },
          ],
        }),
      ],
      now,
    );
    expect(burn(vs)?.category).toBe("CONFLICT");
  });

  it("TEASE_WATCH: vague time (no clock) when codex-reset only files it as reset-related", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const tweets = [{ id, text: "Reset tomorrow, enjoy", lane: "reset_related" as const }];
    const v = burn(classify([crSnap({ now, tweets }), drSnap({ now, events: [] })], now));
    expect(v?.category).toBe("TEASE_WATCH");
  });

  it("BURN_WINDOW_OPEN (low): firm vague time when codex-reset files it as an upcoming announcement", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const v = burn(
      classify(
        [crSnap({ now, tweets: [{ id, text: "Reset tomorrow, enjoy" }] }), drSnap({ now, events: [] })],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.confidence).toBe("low");
  });

  it("vague time is enough when BOTH sources agree", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id, text: "Reset tomorrow, enjoy" }] }),
          drSnap({ now, events: [{ id, kind: "tease", summary: "Reset tomorrow, enjoy" }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.confidence).toBe("high");
  });

  it("CONFLICT: one source files it as banked", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: TEXT }] }),
          drSnap({ now, events: [{ id: POST, kind: "banked", summary: TEXT }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("CONFLICT");
    expect(v?.reasons.join(" ")).toMatch(/didreset files it as banked/);
  });

  it("CONFLICT: a source's structured time differs from the post by > 3 h", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: TEXT }] }),
          drSnap({
            now,
            events: [{ id: POST, kind: "tease", summary: TEXT, effectiveAt: "2026-12-29T09:00:00Z" }],
          }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("CONFLICT");
  });

  it("plan-limited resets never become burn alerts", () => {
    const now = T("2026-12-28T10:00:00Z");
    const text = "Reset tomorrow by 4pm PST, only for Business";
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text }] }),
          drSnap({ now, events: [{ id: POST, kind: "tease", summary: text }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("TEASE_WATCH");
  });

  it("a matching row's plan scope limits an explicit announcement even without a summary", () => {
    const now = T("2026-12-28T10:00:00Z");
    const cr = crSnap({ now, tweets: [{ id: POST, text: TEXT }] });
    const check = (scope: string) =>
      burn(classify([cr, drSnap({ now, events: [{ id: POST, kind: "tease", summary: "", scope }] })], now));
    expect(check("plan:business")?.category).toBe("TEASE_WATCH");
    expect(check("unknown")?.category).toBe("BURN_WINDOW_OPEN");
    expect(check("global")?.category).toBe("BURN_WINDOW_OPEN");
  });

  it("display-only context posts never alert", () => {
    const now = T("2026-12-28T10:00:00Z");
    const vs = classify([crSnap({ now, context: [{ id: POST, text: TEXT }] }), drSnap({ now })], now);
    expect(burn(vs)).toBeUndefined();
  });

  it("posts older than the 72 h lookback cannot open a window", () => {
    const now = T("2026-12-28T10:00:00Z");
    const old = idAt("2026-12-24T09:00:00Z");
    const vs = classify(
      [crSnap({ now, tweets: [{ id: old, text: "Global reset on Tuesday at 4pm PST" }] }), drSnap({ now })],
      now,
    );
    expect(burn(vs)).toBeUndefined();
  });
});

describe("ALREADY_LANDED", () => {
  const landedAt = "2026-12-28T20:40:00Z";
  const before = T("2026-12-28T20:39:59.999Z");
  const at = T(landedAt);
  const announcement = { id: POST, text: TEXT };

  it("a future-dated completion post cannot close the window before publication", () => {
    const cr = crSnap({
      now: before,
      tweets: [announcement],
      context: [{ id: idAt(landedAt), text: "All propagated." }],
    });
    expect(burn(classify([cr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    expect(burn(classify([cr], at))?.category).toBe("ALREADY_LANDED");
  });

  it("a future last_reset_at cannot close the window before that instant", () => {
    const cr = crSnap({ now: before, tweets: [announcement], lastResetAt: landedAt });
    expect(burn(classify([cr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    expect(burn(classify([cr], at))?.category).toBe("ALREADY_LANDED");
  });

  it.each(["Reset", "All propagated."])(
    "waits for the effective time of a didreset row saying '%s'",
    (summary) => {
      const cr = crSnap({ now: before, tweets: [announcement] });
      const dr = drSnap({
        now: before,
        events: [{ id: idAt("2026-12-28T20:00:00Z"), kind: "reset", summary, effectiveAt: landedAt }],
      });
      expect(burn(classify([cr, dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
      expect(burn(classify([cr, dr], at))?.category).toBe("ALREADY_LANDED");
    },
  );

  it("ignores restricted completions even when last_reset_at repeats the same timestamp", () => {
    const id = idAt(landedAt);
    const cr = crSnap({ now: at, tweets: [announcement], lastResetAt: landedAt });
    const dr = drSnap({
      now: at,
      events: [{ id, kind: "reset", summary: "All propagated.", scope: "plan:plus" }],
    });
    expect(burn(classify([cr, dr], at))?.category).toBe("BURN_NOW_SHORT_FUSE");
    const later = T("2026-12-28T21:00:00Z");
    const updated = crSnap({ now: later, tweets: [announcement], lastResetAt: later.toISOString() });
    expect(burn(classify([updated, dr], later))?.category).toBe("ALREADY_LANDED");
  });

  it("a completion limited by its text cannot close a global event", () => {
    const cr = crSnap({
      now: at,
      tweets: [announcement, { id: idAt(landedAt), text: "Reset done only for Business." }],
    });
    expect(burn(classify([cr], at))?.category).toBe("BURN_NOW_SHORT_FUSE");
  });

  it("a plan-specific effective time cannot close a global event via last_reset_at", () => {
    const cr = crSnap({ now: at, tweets: [announcement], lastResetAt: landedAt });
    const dr = drSnap({
      now: at,
      events: [
        {
          id: idAt("2026-12-28T20:00:00Z"),
          kind: "reset",
          summary: "Reset",
          scope: "plan:plus",
          effectiveAt: landedAt,
        },
      ],
    });
    expect(burn(classify([cr, dr], at))?.category).toBe("BURN_NOW_SHORT_FUSE");
  });

  it("a reset row filed early only counts when its effective time enters the window", () => {
    const cr = crSnap({ now: before, tweets: [announcement] });
    const dr = drSnap({
      now: before,
      events: [{ id: idAt("2026-12-28T10:00:00Z"), kind: "reset", summary: "Reset", effectiveAt: landedAt }],
    });
    expect(burn(classify([cr, dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    expect(burn(classify([cr, dr], at))?.category).toBe("ALREADY_LANDED");
  });

  it("conflicting times for one reset row cannot close the window while one is still ahead", () => {
    const earlier = "2026-12-28T20:10:00Z";
    const cr = crSnap({ now: before, tweets: [announcement], lastResetAt: earlier });
    const row = { id: idAt("2026-12-28T20:00:00Z"), kind: "reset", summary: "Reset done." };
    const dr = drSnap({
      now: before,
      events: [
        { ...row, effectiveAt: earlier },
        { ...row, effectiveAt: landedAt },
      ],
    });
    expect(burn(classify([cr, dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    expect(burn(classify([cr, dr], at))?.category).toBe("ALREADY_LANDED");
  });

  describe("delayed feed observations and duplicate rows", () => {
    const id = idAt("2026-12-28T20:00:00Z");
    const observed = "2026-12-28T20:10:00Z";
    const row = { id, kind: "reset", summary: "Reset done." };
    const observation = (postId: string, time: string) => ({
      id: `tracker-${postId}`,
      url: `https://x.com/thsottiaux/status/${postId}`,
      group: "reset",
      confirmed: true,
      announced_at: time,
      summary: "Reset",
    });
    const feed = (postId = id) =>
      normalizeCodexReset(
        {
          tweets: [announcement],
          events: [observation(postId, observed)],
        },
        null,
        before,
      );

    const update = { id: idAt("2026-12-28T18:00:00Z"), text: "Reset today by 4pm PST" };
    const withUpdate = (original: string, text = update.text) =>
      normalizeCodexReset(
        {
          tweets: [
            { id: POST, text: original },
            { ...update, text },
          ],
          events: [observation(POST, observed)],
        },
        null,
        before,
      );

    it("separates deadlines on the same UTC date but different Pacific dates", () => {
      const cr = withUpdate("Reset today at 4pm PST", "Reset today at 3pm PST");
      const verdicts = classify([cr], before);
      expect(verdicts.find((v) => v.key === "burn:2026-12-27")).toMatchObject({
        deadline_at: "2026-12-28T00:00:00.000Z",
        category: "ALREADY_LANDED",
      });
      expect(verdicts.find((v) => v.key === "burn:2026-12-28")).toMatchObject({
        deadline_at: "2026-12-28T23:00:00.000Z",
        category: "BURN_NOW_SHORT_FUSE",
      });
    });

    it.each(["All propagated.", "Reset"])(
      "a late report of an earlier '%s' cannot close a new reset",
      (text) => {
        expect(burn(classify([withUpdate(text)], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
      },
    );

    it("a delayed confirmation of the original announcement covers its same-day update", () => {
      expect(burn(classify([feed(POST)], before))?.category).toBe("ALREADY_LANDED");
      const verdict = burn(classify([withUpdate(TEXT)], before));
      expect(verdict?.category).toBe("ALREADY_LANDED");
      expect(verdict?.postIds).toEqual(expect.arrayContaining([POST, update.id]));
    });

    it("uses a matching active Watch deadline when the original announcement has no clock", () => {
      const cr = normalizeCodexReset(
        {
          tweets: [{ id: POST, text: "Reset incoming" }, update],
          events: [observation(POST, observed)],
          signal: { id: POST, window: { target_at: DEADLINE } },
        },
        null,
        before,
      );
      expect(burn(classify([cr], before))?.category).toBe("ALREADY_LANDED");
    });

    it("uses a valid effective time for an untimed earlier announcement only after it takes effect", () => {
      const cr = withUpdate("Reset incoming");
      const event = { id: POST, kind: "reset", summary: "Reset", effectiveAt: landedAt };
      const dr = drSnap({ now: before, events: [event] });
      expect(burn(classify([cr, dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
      expect(burn(classify([cr, dr], at))?.category).toBe("ALREADY_LANDED");
    });

    it("the effective-time fallback cannot override a completion, denial, plan or explicit deadline", () => {
      const event = { id: POST, kind: "reset", summary: "Reset", effectiveAt: observed };
      const dr = drSnap({ now: before, events: [event] });
      for (const original of ["All propagated.", "No reset", "Reset today at 4pm PST"]) {
        const vs = classify([withUpdate(original), dr], before);
        expect(vs.find((v) => v.key === "burn:2026-12-28")?.category).toBe("BURN_NOW_SHORT_FUSE");
      }
      const watched = normalizeCodexReset(
        {
          tweets: [{ id: POST, text: "Reset incoming" }, update],
          events: [observation(POST, observed)],
          signal: { id: POST, window: { target_at: "2026-12-28T00:00:00Z" } },
        },
        null,
        before,
      );
      expect(classify([watched, dr], before).find((v) => v.key === "burn:2026-12-28")?.category).toBe(
        "BURN_NOW_SHORT_FUSE",
      );
      for (const extra of [{ scope: "plan:plus" }, { effectiveAt: "bad" }, { effectiveAt: null }]) {
        const other = drSnap({ now: before, events: [{ ...event, ...extra }] });
        expect(burn(classify([withUpdate("Reset incoming"), other], before))?.category).toBe(
          "BURN_NOW_SHORT_FUSE",
        );
      }
    });

    it("a valid effective time still has to match the Pacific day of the update", () => {
      const now = T("2026-12-28T08:15:00Z");
      const previousDay = "2026-12-28T07:30:00Z"; // 23:30 PST on December 27
      const cr = normalizeCodexReset(
        {
          tweets: [
            { id: POST, text: "Reset incoming" },
            { id: idAt("2026-12-28T05:00:00Z"), text: "Reset tomorrow at 1am PST" },
          ],
          events: [observation(POST, previousDay)],
        },
        null,
        now,
      );
      const dr = drSnap({
        now,
        events: [{ id: POST, kind: "reset", summary: "Reset", effectiveAt: previousDay }],
      });
      expect(burn(classify([cr, dr], now))?.category).toBe("BURN_NOW_SHORT_FUSE");
    });

    it("keeps posts older than the 72-hour lookback out of completion evidence", () => {
      const old = { id: idAt("2026-12-25T18:00:00Z"), text: "Reset on Monday at 4pm PT" };
      const cr = normalizeCodexReset(
        { tweets: [old, update], events: [observation(old.id, observed)] },
        null,
        before,
      );
      expect(burn(classify([cr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    });

    it("same-day linkage cannot bypass denials, restricted plans or future effective times", () => {
      const denied = withUpdate("No reset tomorrow by 4pm PST");
      expect(burn(classify([denied], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
      for (const extra of [{ scope: "plan:pro" }, { effectiveAt: "2026-12-28T22:00:00Z" }]) {
        const dr = drSnap({ now: before, events: [{ id: POST, kind: "reset", summary: TEXT, ...extra }] });
        expect(burn(classify([withUpdate(TEXT), dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
      }
    });

    it("a later post can confirm today and announce tomorrow in separate sentences", () => {
      const next = { id, text: "All propagated. Tomorrow we reset again at 4pm PST." };
      const cr = crSnap({ now: before, tweets: [update, next] });
      const verdicts = classify([cr], before);
      expect(verdicts.find((v) => v.key === "burn:2026-12-28")?.category).toBe("ALREADY_LANDED");
      expect(verdicts.find((v) => v.key === "burn:2026-12-29")?.category).toBe("BURN_WINDOW_OPEN");
    });

    it("links a delayed observation to the plan restriction on its original post", () => {
      const dr = drSnap({ now: before, events: [{ ...row, scope: "plan:business" }] });
      expect(burn(classify([feed(), dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    });

    it("a delayed observation cannot bypass a later effective time", () => {
      const dr = drSnap({ now: before, events: [{ ...row, effectiveAt: landedAt }] });
      expect(burn(classify([feed(), dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
      expect(burn(classify([feed(), dr], at))?.category).toBe("ALREADY_LANDED");
    });

    it("keeps a distinct global observation even at a restricted event's effective time", () => {
      const dr = drSnap({ now: before, events: [{ ...row, scope: "plan:business", effectiveAt: observed }] });
      const independent = feed(idAt("2026-12-28T19:55:00Z"));
      expect(burn(classify([independent, dr], before))?.category).toBe("ALREADY_LANDED");
    });

    it.each(["2026-12-28T20:05:00Z", observed])(
      "keeps an independent global observation at %s in either order",
      (time) => {
        const dr = drSnap({ now: before, events: [{ ...row, scope: "plan:business" }] });
        const restricted = observation(id, observed);
        const global = observation(idAt("2026-12-28T19:59:00Z"), time);
        for (const events of [
          [restricted, global],
          [global, restricted],
        ]) {
          const cr = normalizeCodexReset({ tweets: [announcement], events }, null, before);
          expect(burn(classify([cr, dr], before))?.category).toBe("ALREADY_LANDED");
        }
      },
    );

    it("does not mistake the original announcement's delayed observation for an early landing", () => {
      const dr = drSnap({
        now: before,
        events: [{ ...row, id: POST, summary: TEXT, effectiveAt: "2026-12-28T22:00:00Z" }],
      });
      expect(burn(classify([feed(POST), dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    });

    it.each(["bad", "2027-02-29T20:10:00Z"])(
      "keeps a valid completion in either order with a malformed duplicate %s",
      (bad) => {
        const cr = crSnap({ now: before, tweets: [announcement] });
        const events = [
          { ...row, effectiveAt: bad },
          { ...row, effectiveAt: "2026-12-29T01:10:00+05:00" },
        ];
        for (const order of [events, [...events].reverse()]) {
          const dr = drSnap({ now: before, events: order });
          expect(burn(classify([cr, dr], before))?.category).toBe("ALREADY_LANDED");
        }
      },
    );

    it("does not turn a malformed duplicate announcement into a time conflict", () => {
      const cr = crSnap({ now: before, tweets: [announcement] });
      const base = { id: POST, kind: "reset", summary: TEXT };
      const dr = drSnap({
        now: before,
        events: [
          { ...base, effectiveAt: DEADLINE },
          { ...base, effectiveAt: "2027-02-29T20:10:00Z" },
        ],
      });
      expect(burn(classify([cr, dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    });

    it("does not infer a completion when all the supplied effective times are malformed", () => {
      const dr = drSnap({
        now: before,
        events: [
          { ...row, effectiveAt: "bad" },
          { ...row, effectiveAt: "" },
        ],
      });
      expect(burn(classify([feed(), dr], before))?.category).toBe("BURN_NOW_SHORT_FUSE");
    });
  });

  it("when a later completion post appears", () => {
    const now = T("2026-12-28T21:00:00Z");
    const done = idAt("2026-12-28T20:40:00Z");
    const v = burn(
      classify(
        [
          crSnap({
            now,
            tweets: [
              { id: POST, text: TEXT },
              { id: done, text: "All propagated. Enjoy." },
            ],
          }),
          drSnap({ now, events: [{ id: POST, kind: "tease", summary: TEXT }] }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("ALREADY_LANDED");
  });

  it("when codex-reset's last_reset_at moves past the announcement", () => {
    const now = T("2026-12-28T21:00:00Z");
    const cr = crSnap({ now, tweets: [announcement], lastResetAt: "2026-12-28T20:30:00Z" });
    expect(burn(classify([cr, drSnap({ now })], now))?.category).toBe("ALREADY_LANDED");
    // Older feed snapshots have the aggregate without per-row observation metadata.
    expect(burn(classify([{ ...cr, via: "feed" }], now))?.category).toBe("ALREADY_LANDED");
  });

  it("presumed as soon as the deadline has passed (a burn needs a future reset)", () => {
    const now = T("2026-12-29T00:15:00Z");
    const v = burn(classify([crSnap({ now, tweets: [{ id: POST, text: TEXT }] }), drSnap({ now })], now));
    expect(v?.category).toBe("ALREADY_LANDED");
    expect(v?.reasons.join(" ")).toMatch(/presumed/);
  });

  it("an older reset landing does NOT close a new announcement (completion must come after it)", () => {
    const now = T("2026-12-28T10:00:00Z");
    const v = burn(
      classify(
        [
          crSnap({ now, tweets: [{ id: POST, text: TEXT }], lastResetAt: "2026-12-27T17:00:00Z" }),
          drSnap({ now }),
        ],
        now,
      ),
    );
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
  });
});

describe("BANKED_DO_NOT_BURN, TEASE_WATCH, OUTAGE_NOT_LIMIT, IGNORE", () => {
  it("didreset kind=banked + codex-reset credits row", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const text = "Loading a banked reset in everyone's paid accounts.";
    const vs = classify(
      [
        crSnap({ now, rows: [{ id, group: "credits", summary: text, banked_state: "announced" }] }),
        drSnap({ now, events: [{ id, kind: "banked", summary: text }] }),
      ],
      now,
    );
    const v = vs.find((x) => x.key === `banked:${id}`);
    expect(v?.category).toBe("BANKED_DO_NOT_BURN");
    expect(v?.confidence).toBe("high");
    expect(burn(vs)).toBeUndefined();
  });

  it("banked posts older than 24 h are not pushed again", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-27T08:00:00Z");
    const vs = classify(
      [crSnap({ now }), drSnap({ now, events: [{ id, kind: "banked", summary: "Banked reset" }] })],
      now,
    );
    expect(vs.find((x) => x.category === "BANKED_DO_NOT_BURN")).toBeUndefined();
  });

  it("TEASE_WATCH for hints, and for a rising forecast", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const vs = classify(
      [
        crSnap({ now, tweets: [{ id, text: "Maybe a reset soon 👀" }], prob24: 72, contextState: "TEASE" }),
        drSnap({ now }),
      ],
      now,
    );
    expect(vs.find((x) => x.key === `tease:${id}`)?.category).toBe("TEASE_WATCH");
    expect(vs.find((x) => x.key.startsWith("tease:forecast:"))?.category).toBe("TEASE_WATCH");
  });

  it("TEASE_WATCH for an active Watch with no time", () => {
    const now = T("2026-12-28T10:00:00Z");
    const vs = classify(
      [crSnap({ now, watch: { postId: idAt("2026-12-28T09:00:00Z") } }), drSnap({ now })],
      now,
    );
    expect(vs.find((x) => x.key.startsWith("tease:watch:"))?.category).toBe("TEASE_WATCH");
  });

  it("OUTAGE_NOT_LIMIT for outage posts", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const vs = classify(
      [
        crSnap({
          now,
          tweets: [
            {
              id,
              text: "We are investigating an outage affecting Codex. Not a limits issue.",
              lane: "reset_related",
            },
          ],
        }),
        drSnap({ now }),
      ],
      now,
    );
    expect(vs.find((x) => x.postId === id)?.category).toBe("OUTAGE_NOT_LIMIT");
  });

  it("IGNORE for unrelated chatter", () => {
    const now = T("2026-12-28T10:00:00Z");
    const id = idAt("2026-12-28T09:00:00Z");
    const vs = classify(
      [crSnap({ now, context: [{ id, text: "Better be on top of your token game" }] }), drSnap({ now })],
      now,
    );
    expect(vs.find((x) => x.postId === id)?.category).toBe("IGNORE");
  });
});

describe("didreset lag detection", () => {
  it("lagging when its newest reset is > 24 h older than codex-reset's", () => {
    const now = T("2026-12-28T10:00:00Z");
    const snaps = [
      crSnap({ now, lastResetAt: "2026-12-28T00:02:32Z" }),
      drSnap({
        now,
        events: [{ id: idAt("2026-12-12T04:09:55Z"), kind: "reset", summary: "Reset landed." }],
      }),
    ];
    expect(didresetLagging(snaps)).toBe(true);
    const v = classify(
      [
        ...snaps
          .slice(0, 1)
          .map(() =>
            crSnap({ now, lastResetAt: "2026-12-28T00:02:32Z", tweets: [{ id: POST, text: TEXT }] }),
          ),
        snaps[1],
      ],
      now,
    );
    expect(burn(v)?.stances.didreset).toBe("lagging");
  });
});
