import { describe, expect, it } from "vitest";
import { classify } from "../src/classify";
import { decide } from "../src/decide";
import { analyzeText } from "../src/parse";
import { crSnap, drSnap, idAt, T } from "./helpers";

const now = T("2026-12-28T15:00:00Z");
const post = T("2026-12-28T09:00:00Z");
const id = idAt(post.toISOString());
const target = "2026-12-29T00:00:00.000Z"; // 4pm Pacific on 28 December

function verdicts(text: string, summary?: string, watch = false) {
  return classify(
    [
      crSnap({ now, tweets: [{ id, text }], watch: watch ? { postId: id, target_at: target } : null }),
      drSnap({ now, events: summary ? [{ id, kind: "tease", summary }] : [] }),
    ],
    now,
  );
}

describe("reset denials and corrections", () => {
  it.each([
    "No reset today at 4pm PT",
    "There won’t be a reset today at 4pm PT",
    "There will be no Codex reset at 4pm PT",
    "Today’s reset at 4pm PT is cancelled",
    "We are not doing a reset today at 4pm PT",
    "The reset scheduled for today at 4pm PT is canceled.",
    "We won't reset limits by 4pm PT",
    "We’re not resetting usage limits at 4pm PT",
    "The reset won’t happen today at 4pm PT",
    "The reset is cancelled today at 4pm PT",
    "No reset today. Higher limits arrive at 4pm PT.",
    "No reset today. There will be another one tomorrow. Office hours start at 4pm PT.",
    "No reset today. There will be another one tomorrow. Office hours are back. At 4pm PT.",
    "No global reset today at 4pm PT, but office hours start at 6pm PT.",
    "Reset today at 4pm PT. Correction: no reset today.",
  ])("ignores a denied deadline in %s", (text) => {
    expect(analyzeText(text, post).future).toBeNull();
    expect(verdicts(text).some((v) => v.category.startsWith("BURN_"))).toBe(false);
  });

  it.each([
    ["No reset today", undefined],
    ["No reset today at 4pm PT", "Global reset today at 4pm PT"],
    ["Today’s reset at 4pm PT has been cancelled", "Global reset today at 4pm PT"],
    ["Global reset today at 4pm PT", "We will not reset limits today"],
    ["No reset today. Another reset is coming.", "Reset at 4pm PT"],
  ])("keeps a denial in either source stronger than a Watch or summary (%s)", (text, summary) => {
    const decisions = decide(verdicts(text, summary, true), {}, now).decisions;
    expect(decisions.filter((d) => d.send)).toEqual([]);
  });

  it.each([
    "No reset today at 4pm PT. Global reset tomorrow at 9am PT.",
    "No reset today. There will be another one tomorrow. Lands at 9am PT.",
    "We won't reset at 4pm PT, but we will reset tomorrow at 9am PT.",
  ])("uses only the explicitly corrected time in %s", (text) => {
    const corrected = "2026-12-29T17:00:00.000Z";
    expect(analyzeText(text, post).future?.deadline.toISOString()).toBe(corrected);
    expect(verdicts(text).find((v) => v.category.startsWith("BURN_"))?.deadline_at).toBe(corrected);
  });

  it("does not mistake a denial tagged as a reset for completion of an earlier announcement", () => {
    const denied = idAt("2026-12-28T14:30:00Z");
    const result = classify(
      [
        crSnap({ now, tweets: [{ id, text: "Reset today at 10am PT" }] }),
        drSnap({ now, events: [{ id: denied, kind: "reset", summary: "No reset today" }] }),
      ],
      now,
    );
    expect(result.find((v) => v.postId === id)?.category).toBe("BURN_NOW_SHORT_FUSE");
  });
});

describe("single-plan audiences", () => {
  it.each([
    ["Reset for all Business users tomorrow at 9am PT", "business"],
    ["Pro users will get a reset tomorrow at 9am PT", "pro"],
    ["All Business users get a reset tomorrow at 9am PT", "business"],
    ["All ChatGPT Plus subscribers will receive a reset tomorrow at 9am PT", "plus"],
    ["Reset for Pro users tomorrow at 9am PT", "pro"],
    ["Reset for Pro tomorrow at 9am PT", "pro"],
    ["Reset for all ChatGPT Plus subscribers tomorrow at 9am PT", "plus"],
    ["Reset tomorrow at 9am PT. Only for Enterprise.", "enterprise"],
    ["Reset tomorrow at 9am PT. For Pro users.", "pro"],
  ])("keeps %s out of global alerts", (text, plan) => {
    expect(analyzeText(text, post).planOnly).toBe(plan);
    const result = verdicts(text, "Global reset tomorrow at 9am PT");
    expect(result.some((v) => v.category.startsWith("BURN_"))).toBe(false);
  });

  it("does not infer a global alert from a Watch on a plan-specific announcement", () => {
    expect(
      verdicts("Reset for all Pro users", undefined, true).some((v) => v.category.startsWith("BURN_")),
    ).toBe(false);
  });
});

describe("affirmative controls", () => {
  it.each([
    "Reset no later than 4pm PT today",
    "Reset today at 4pm PT for everyone, not only for Pro users",
    "The reset is not only for Pro users. It will land today at 4pm PT.",
    "Reset for all Plus, Pro and Business users today at 4pm PT",
    "Reset for Pro users and Business users today at 4pm PT",
    "Plus and Pro users will get a reset today at 4pm PT",
    "Pro users got a reset yesterday. Global reset today at 4pm PT",
    "For Pro users, office hours are tomorrow. Global reset today at 4pm PT.",
    "The reset at 4pm PT is not cancelled.",
    "The reset scheduled for today at 4pm PT is not cancelled.",
    "We are doing a reset today no later than 4pm PT.",
    "Office hours for Pro users are tomorrow. Global reset today at 4pm PT",
    "Global reset today at 4pm PT. Office hours are only for Business users.",
    "No worries, global reset today at 4pm PT",
  ])("keeps a valid alert for %s", (text) => {
    expect(analyzeText(text, post).planOnly).toBeNull();
    expect(verdicts(text).find((v) => v.category.startsWith("BURN_"))?.deadline_at).toBe(target);
  });
});
