import { describe, expect, it } from "vitest";
import { fetchCodexReset, fetchDidReset } from "../src/fetchers";
import { _resetIsolateMemory, runPoll } from "../src/poll";
import { FakeKV, idAt, T } from "./helpers";

const now = T("2026-12-28T15:00:00Z");
const limited = (value: string | null) =>
  new Response(null, { status: 429, headers: value === null ? {} : { "retry-after": value } });

describe("source rate limits", () => {
  it.each([
    null,
    " ",
    "n/a",
    "-1",
    "1.5",
    "1e2",
    "99999999999999",
    "Tue, 31 Feb 2026 10:00:00 GMT",
    "Mon, 01 Jan 10001 12:00:00 GMT",
  ])("backs off five minutes for an unusable Retry-After (%s)", async (value) => {
    const result = await fetchCodexReset("test", now, async () => limited(value));
    expect(result).toMatchObject({ ok: false, retryAfter: "2026-12-28T15:05:00.000Z" });
  });

  it.each([
    ["0", now.toISOString()],
    [" 0012 ", "2026-12-28T15:00:12.000Z"],
    ["Mon, 28 Dec 2026 15:10:00 GMT", "2026-12-28T15:10:00.000Z"],
    ["Monday, 28-Dec-26 15:10:00 GMT", "2026-12-28T15:10:00.000Z"],
    ["Mon Dec 28 15:10:00 2026", "2026-12-28T15:10:00.000Z"],
  ])("honors Retry-After %s and skips CSV on JSON rate limits", async (value, retryAfter) => {
    const calls: string[] = [];
    const result = await fetchDidReset("test", now, async (url) => {
      calls.push(new URL(String(url)).pathname);
      return limited(value);
    });
    expect(result).toMatchObject({ ok: false, retryAfter });
    expect(calls).toEqual(["/api/timeline"]);
  });

  it("honors a rate limit on the CSV fallback after a JSON failure", async () => {
    const result = await fetchDidReset("test", now, async (url) =>
      String(url).includes(".csv") ? limited("120") : new Response(null, { status: 500 }),
    );
    expect(result).toMatchObject({ ok: false, retryAfter: "2026-12-28T15:02:00.000Z" });
  });

  it("keeps the other source live and resumes the affected one at the backoff boundary", async () => {
    _resetIsolateMemory();
    const env = { RADAR_KV: new FakeKV() as unknown as KVNamespace };
    const id = idAt("2026-12-28T14:00:00Z");
    let feed = 0,
      timeline = 0;
    const fetcher: typeof fetch = async (url) => {
      if (String(url).endsWith("/feed")) {
        if (++feed === 1) return limited("99999999999999");
        return Response.json({ tweets: [], events: [] });
      }
      timeline++;
      return Response.json({ events: [{ id, kind: "tease", summary: "Global reset today by 4pm PST" }] });
    };
    const sender = async () => ({ ok: true, status: 200 });
    const poll = (min: number) =>
      runPoll({ env, now: new Date(now.getTime() + min * 60_000), fetcher, sender });
    const first = await poll(0);
    expect(first.decisions).toContainEqual(
      expect.objectContaining({ category: "BURN_WINDOW_OPEN", sent: true }),
    );
    const waiting = await poll(4);
    expect(waiting.sources[0].error).toBe("backoff");
    expect(waiting.state.health["codex-reset"].streak).toBe(1);
    expect(waiting.pushes).toHaveLength(0);
    expect([feed, timeline]).toEqual([1, 2]);
    const resumed = await poll(5);
    expect([feed, timeline]).toEqual([2, 3]);
    expect(resumed.state.health["codex-reset"]).toMatchObject({ streak: 0, retryAfter: null });
  });
});
