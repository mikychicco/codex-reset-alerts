// A reduced example based on the 2026-12-29 announcement.
// Tibo replied "We will reset again tomorrow" at 00:58 UTC with no clock time.
// The radar used to log it only; a firm, dated post that codex-reset files as
// an upcoming announcement now sends a burn alert that says no time was given.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classify } from "../src/classify";
import type { Env } from "../src/config";
import { formatAlert, type PushMessage } from "../src/format";
import { runPoll } from "../src/poll";
import { normalizeCodexReset } from "../src/sources/codexReset";
import { normalizeDidResetJson } from "../src/sources/didReset";
import { FakeKV, T } from "./helpers";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "untimed");
const load = (f: string) => JSON.parse(readFileSync(join(DIR, f), "utf8"));
const POST = "2137714741552595054"; // "We will reset again tomorrow"

const snaps = (now: Date) => [
  normalizeCodexReset(load("codex-reset-feed.json"), null, now),
  normalizeDidResetJson(load("didreset-timeline.json"), now),
];
const verdictAt = (iso: string) => {
  const now = T(iso);
  return classify(snaps(now), now).find((v) => v.postId === POST || v.postIds?.includes(POST));
};

describe("29 Dec 2026: 'We will reset again tomorrow' (no clock time)", () => {
  it("is a low-confidence burn window, earliest 08:00 PT, by the end of the Pacific day", () => {
    const v = verdictAt("2026-12-29T11:00:00Z");
    expect(v?.category).toBe("BURN_WINDOW_OPEN");
    expect(v?.confidence).toBe("low");
    expect(v?.reset_at).toBe("2026-12-29T16:00:00.000Z");
    expect(v?.deadline_at).toBe("2026-12-30T07:59:00.000Z");
  });

  it("the alert never prints a made-up clock time as the reset time", () => {
    const now = T("2026-12-29T11:00:00Z");
    const msg = formatAlert(verdictAt(now.toISOString())!, now);
    expect(msg.title).toContain("No exact time");
    expect(msg.message).toContain("The Pacific day ends at Wed 08:59 CET");
    expect(msg.title).not.toMatch(/Reset at /);
    expect(msg.message).toContain("low confidence");
  });

  it("the same text stays silent if codex-reset does not file it as an upcoming announcement", () => {
    const now = T("2026-12-29T11:00:00Z");
    const feed = load("codex-reset-feed.json");
    feed.events = feed.events.filter((e: { id: string }) => e.id !== POST);
    feed.signal = null;
    for (const t of feed.tweets) if (t.id === POST) t.kind = "other";
    const cr = normalizeCodexReset(feed, null, now);
    const dr = normalizeDidResetJson(load("didreset-timeline.json"), now);
    const v = classify([cr, dr], now).find((x) => x.postId === POST);
    expect(v?.category.startsWith("BURN_") ?? false).toBe(false);
  });

  it("hedged wording with no clock time stays silent", () => {
    const now = T("2026-12-29T11:00:00Z");
    const feed = load("codex-reset-feed.json");
    for (const t of feed.tweets) if (t.id === POST) t.text = "We might reset again tomorrow";
    for (const e of feed.events) if (e.id === POST) e.summary = "We might reset again tomorrow";
    if (feed.signal?.tweet_id === POST) feed.signal.summary = "We might reset again tomorrow";
    const v = classify(
      [normalizeCodexReset(feed, null, now), normalizeDidResetJson(load("didreset-timeline.json"), now)],
      now,
    ).find((x) => x.postId === POST);
    expect(v?.category).toBe("TEASE_WATCH");
  });

  it("end to end: waits for quiet hours to end, then one window alert and one short-fuse alert", async () => {
    const kv = new FakeKV();
    const env = { RADAR_KV: kv as unknown as KVNamespace } as Env;
    const sent: Array<{ at: string; msg: PushMessage }> = [];
    let clock = "";
    const sender = async (msg: PushMessage) => {
      sent.push({ at: clock, msg });
      return { ok: true, status: 200 };
    };
    for (
      let t = T("2026-12-29T01:00:00Z").getTime();
      t <= T("2026-12-29T15:00:00Z").getTime();
      t += 5 * 60_000
    ) {
      const now = new Date(t);
      clock = now.toISOString();
      await runPoll({ env, now, sender, snapshots: snaps(now) });
    }
    const alerts = sent
      .filter((s) => !/^Radar/.test(s.msg.title))
      .map((s) => `${s.at.slice(11, 16)} p${s.msg.priority} ${s.msg.title}`);
    expect(alerts).toEqual([
      "07:00 p3 Reset announced · No exact time",
      "12:05 p5 Reset soon · No exact time",
    ]);
  });
});
