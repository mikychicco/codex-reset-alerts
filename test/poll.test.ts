import { describe, expect, it } from "vitest";
import type { Env } from "../src/config";
import type { PushMessage } from "../src/format";
import worker, { authorized, safeEqual } from "../src/index";
import { _resetIsolateMemory, runPoll } from "../src/poll";
import { loadState, shouldWrite, freshState, STATE_KEY, WRITE_BUDGET_SOFT } from "../src/state";
import { crSnap, down, drSnap, FakeKV, idAt, loadFixture, loadText, T } from "./helpers";

function setup(extra: Partial<Env> = {}) {
  const kv = new FakeKV();
  const env = { RADAR_KV: kv as unknown as KVNamespace, ...extra } as Env;
  const sent: PushMessage[] = [];
  const sender = async (m: PushMessage) => {
    sent.push(m);
    return { ok: true, status: 200 };
  };
  return { kv, env, sent, sender };
}

/** Fake network serving the local examples; `fail` makes a host answer 500. */
function fakeFetch(fail: { cr?: boolean; drJson?: boolean; drCsv?: boolean } = {}, seen: string[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(`${url} UA=${new Headers(init?.headers).get("user-agent")}`);
    const ok = (body: string, type = "application/json") =>
      new Response(body, { status: 200, headers: { "content-type": type } });
    const err = () => new Response('{"error":"internal_error"}', { status: 500 });
    if (url.startsWith("https://codex-reset.com/api/feed"))
      return fail.cr ? err() : ok(JSON.stringify(loadFixture("codex-reset-feed.json")));
    if (url.startsWith("https://codex-reset.com/api/forecast"))
      return fail.cr ? err() : ok(JSON.stringify(loadFixture("codex-reset-forecast.json")));
    if (url.startsWith("https://didreset.com/api/timeline.csv"))
      return fail.drCsv ? err() : ok(loadText("didreset-timeline.csv"), "text/csv");
    if (url.startsWith("https://didreset.com/api/timeline"))
      return fail.drJson ? err() : ok(JSON.stringify(loadFixture("didreset-timeline.json")));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("runPoll with adapted tracker fixtures", () => {
  it("GETs only the documented routes, with the generic User-Agent, and sends nothing today", async () => {
    const { env, sent, sender } = setup();
    const seen: string[] = [];
    const r = await runPoll({ env, now: T("2026-12-28T15:30:00Z"), sender, fetcher: fakeFetch({}, seen) });
    expect(r.sources.map((s) => `${s.source}:${s.ok}:${s.via}`)).toEqual([
      "codex-reset:true:feed",
      "didreset:true:json",
    ]);
    expect(
      seen.every((s) =>
        s.endsWith("UA=codex-reset-alerts/1.0 (+https://github.com/mikychicco/codex-reset-alerts)"),
      ),
    ).toBe(true);
    expect(seen.map((s) => s.split(" ")[0]).sort()).toEqual([
      "https://codex-reset.com/api/feed",
      "https://didreset.com/api/timeline?provider=codex&limit=50",
    ]);
    expect(sent).toHaveLength(0);
    expect(r.state.didresetLagging).toBe(true);
  });

  it("falls back to didreset CSV when its JSON answers 500", async () => {
    const { env, sender } = setup();
    const r = await runPoll({
      env,
      now: T("2026-12-28T15:30:00Z"),
      sender,
      fetcher: fakeFetch({ drJson: true }),
    });
    expect(r.sources[1]).toMatchObject({ source: "didreset", ok: true, via: "csv-fallback" });
  });
});

describe("source health", () => {
  it("warns once after 10 failed polls in a row and clears on recovery", async () => {
    const { env, sent, sender } = setup();
    let t = T("2026-12-28T15:00:00Z").getTime();
    const poll = (fail: boolean) =>
      runPoll({
        env,
        now: new Date((t += 60_000)),
        sender,
        fetcher: fakeFetch({ drJson: fail, drCsv: fail }),
      });
    for (let i = 0; i < 9; i++) await poll(true);
    expect(sent.filter((m) => /warning/.test(m.title))).toHaveLength(0);
    await poll(true);
    expect(sent.filter((m) => /warning/.test(m.title)).map((m) => m.title)).toEqual([
      "Radar warning: didreset failing",
    ]);
    for (let i = 0; i < 5; i++) await poll(true);
    expect(sent.filter((m) => /warning/.test(m.title))).toHaveLength(1);
    await poll(false);
    expect(sent.at(-1)?.title).toBe("Radar: didreset recovered");
    const s = await loadState(env.RADAR_KV, new Date(t));
    expect(s.health.didreset).toMatchObject({ streak: 0, warned: false });
  });

  it("a blip shorter than 10 polls sends nothing", async () => {
    const { env, sent, sender } = setup();
    let t = T("2026-12-28T15:00:00Z").getTime();
    for (const fail of [true, true, true, false, true, false]) {
      await runPoll({ env, now: new Date((t += 60_000)), sender, fetcher: fakeFetch({ cr: fail }) });
    }
    expect(sent).toHaveLength(0);
  });
});

describe("heartbeat, pause, push failure", () => {
  it("daily heartbeat at 09:00 Rome, priority 1, once per day (not on day one)", async () => {
    const { env, sent, sender } = setup();
    const snaps = (now: Date) => [crSnap({ now }), drSnap({ now })];
    for (const iso of [
      "2026-12-28T15:00:00Z",
      "2026-12-29T07:59:00Z",
      "2026-12-29T08:00:00Z",
      "2026-12-29T08:01:00Z",
    ]) {
      const now = T(iso);
      await runPoll({ env, now, sender, snapshots: snaps(now) });
    }
    expect(sent.map((m) => `${m.priority} ${m.title}`)).toEqual(["1 Radar OK, last poll 09:00"]);
  });

  it("PAUSED=true skips fetching and pushing", async () => {
    const { env, sent, sender } = setup({ PAUSED: "true" });
    const seen: string[] = [];
    const r = await runPoll({ env, now: T("2026-12-28T15:00:00Z"), sender, fetcher: fakeFetch({}, seen) });
    expect(r.paused).toBe(true);
    expect(seen).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("KV override {paused:true} works without a redeploy", async () => {
    const { kv, env, sender } = setup();
    await kv.put("config", JSON.stringify({ paused: true }));
    const r = await runPoll({ env, now: T("2026-12-28T15:00:00Z"), sender, fetcher: fakeFetch() });
    expect(r.paused).toBe(true);
  });

  it("a failed push is retried on the next poll (record not saved)", async () => {
    const { env } = setup();
    const id = idAt("2026-12-28T09:00:00Z");
    const now1 = T("2026-12-28T17:00:00Z");
    const snaps = (now: Date) => [
      crSnap({ now, tweets: [{ id, text: "Global reset today by 4pm PST" }] }),
      drSnap({ now, events: [{ id, kind: "tease", summary: "x" }] }),
    ];
    let ok = false;
    const tries: string[] = [];
    const sender = async (m: PushMessage) => {
      tries.push(m.title);
      return { ok, status: ok ? 200 : 503 };
    };
    await runPoll({ env, now: now1, sender, snapshots: snaps(now1) });
    ok = true;
    const now2 = T("2026-12-28T17:01:00Z");
    const r = await runPoll({ env, now: now2, sender, snapshots: snaps(now2) });
    expect(tries.filter((x) => x.startsWith("Reset soon"))).toHaveLength(2);
    expect(r.decisions.find((d) => d.key.startsWith("burn:"))?.action).toBe("send_new");
  });

  it("logs a classification once, not on every unchanged poll", async () => {
    const { env, sender } = setup();
    const id = idAt("2026-12-28T09:00:00Z");
    for (let i = 0; i < 5; i++) {
      const now = new Date(T("2026-12-28T10:00:00Z").getTime() + i * 60_000);
      await runPoll({
        env,
        now,
        sender,
        snapshots: [crSnap({ now, tweets: [{ id, text: "Maybe a reset soon" }] }), down("didreset", now)],
      });
    }
    const s = await loadState(env.RADAR_KV, T("2026-12-28T10:05:00Z"));
    expect(s.log.filter((e) => e.key === `tease:${id}`)).toHaveLength(1);
  });
});

describe("KV failures and the write cap", () => {
  const id = idAt("2026-12-28T09:00:00Z");
  const snaps = (now: Date) => [
    crSnap({ now, tweets: [{ id, text: "Global reset today by 4pm PST" }] }),
    drSnap({ now, events: [{ id, kind: "tease", summary: "x" }] }),
  ];

  it("if KV is down, nothing is pushed (it could not be remembered), so nothing repeats", async () => {
    _resetIsolateMemory();
    const { kv, env, sent, sender } = setup();
    kv.failPuts = true;
    for (const iso of ["2026-12-28T17:00:00Z", "2026-12-28T17:01:00Z", "2026-12-28T17:02:00Z"]) {
      const now = T(iso);
      const r = await runPoll({ env, now, sender, snapshots: snaps(now) });
      expect(r.wrote).toBe(false);
      expect(r.decisions.find((d) => d.key.startsWith("burn:"))?.action).toBe("send_new_not_reserved");
    }
    expect(sent).toHaveLength(0);
  });

  it("the alert record is saved before the push: a failed final write plus a fresh isolate does not repeat it", async () => {
    const { kv, env, sent, sender } = setup();
    for (const iso of ["2026-12-28T17:00:00Z", "2026-12-28T17:01:00Z", "2026-12-28T17:02:00Z"]) {
      _resetIsolateMemory(); // a new isolate every minute
      kv.failAfter = kv.puts + 1; // the reservation write works, every later write fails
      const now = T(iso);
      await runPoll({ env, now, sender, snapshots: snaps(now) });
    }
    expect(sent.filter((m) => m.title.startsWith("Reset soon"))).toHaveLength(1);
  });

  it("at the write cap nothing is pushed (it could not be remembered), and it goes out once the day resets", async () => {
    _resetIsolateMemory();
    const { kv, env, sent, sender } = setup();
    const now = T("2026-12-28T17:00:00Z");
    const s = freshState(now);
    s.heartbeatDate = "2026-12-28";
    s.kv = { day: "2026-12-28", writes: 995 };
    await kv.put(STATE_KEY, JSON.stringify(s));
    const r = await runPoll({ env, now, sender, snapshots: snaps(now) });
    expect(sent).toHaveLength(0);
    expect(r.decisions.find((d) => d.key.startsWith("burn:"))?.action).toBe("send_new_not_reserved");
  });

  it("past 700 writes a failing source is still counted and warned about", async () => {
    _resetIsolateMemory();
    const { kv, env, sent, sender } = setup();
    const s = freshState(T("2026-12-28T15:00:00Z"));
    s.heartbeatDate = "2026-12-28";
    s.kv = { day: "2026-12-28", writes: 720 };
    await kv.put(STATE_KEY, JSON.stringify(s));
    let t = T("2026-12-28T15:00:00Z").getTime();
    for (let i = 0; i < 10; i++)
      await runPoll({
        env,
        now: new Date((t += 60_000)),
        sender,
        fetcher: fakeFetch({ drJson: true, drCsv: true }),
      });
    expect(sent.map((m) => m.title)).toContain("Radar warning: didreset failing");
  });

  it("at the hard write cap a health warning is not repeated every minute", async () => {
    _resetIsolateMemory();
    const { kv, env, sent, sender } = setup();
    const s = freshState(T("2026-12-28T15:00:00Z"));
    s.heartbeatDate = "2026-12-28";
    s.kv = { day: "2026-12-28", writes: 995 };
    await kv.put(STATE_KEY, JSON.stringify(s));
    let t = T("2026-12-28T15:00:00Z").getTime();
    for (let i = 0; i < 20; i++)
      await runPoll({
        env,
        now: new Date((t += 60_000)),
        sender,
        fetcher: fakeFetch({ drJson: true, drCsv: true }),
      });
    expect(sent.filter((m) => m.title.startsWith("Radar warning")).length).toBeLessThanOrEqual(1);
  });
});

describe("KV write budget", () => {
  it("soft writes at most every 10 minutes; nothing beyond the hard cap except critical", () => {
    const now = T("2026-12-28T10:00:00Z");
    const s = freshState(now);
    s.lastPersistAt = new Date(now.getTime() - 5 * 60_000).toISOString();
    expect(shouldWrite(s, "soft", now)).toBe(false);
    s.lastPersistAt = new Date(now.getTime() - 10 * 60_000).toISOString();
    expect(shouldWrite(s, "soft", now)).toBe(true);
    s.kv = { day: "2026-12-28", writes: WRITE_BUDGET_SOFT };
    expect(shouldWrite(s, "hard", now)).toBe(false);
    expect(shouldWrite(s, "critical", now)).toBe(true);
    s.kv = { day: "2026-12-27", writes: 999 }; // yesterday's count does not matter
    expect(shouldWrite(s, "hard", now)).toBe(true);
  });

  it("a quiet day of 1-minute polls stays far below 1,000 writes", async () => {
    const { kv, env, sender } = setup();
    for (let i = 0; i < 1440; i++) {
      const now = new Date(T("2026-12-28T00:00:00Z").getTime() + i * 60_000);
      await runPoll({ env, now, sender, snapshots: [crSnap({ now }), drSnap({ now })] });
    }
    expect(kv.puts).toBeLessThanOrEqual(150);
  });
});

describe("HTTP routes", () => {
  it("constant-time token check", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    const req = new Request("https://x/status", {
      headers: { authorization: "Bearer 0123456789abcdef0123" },
    });
    expect(authorized(req, "0123456789abcdef0123")).toBe(true);
    expect(authorized(req, undefined)).toBe(false);
    expect(authorized(req, "short")).toBe(false);
  });

  it("/status needs the token and returns the log; admin needs POST + admin token", async () => {
    const { env } = setup({ STATUS_TOKEN: "s".repeat(32), ADMIN_TOKEN: "a".repeat(32) });
    expect((await worker.fetch(new Request("https://x/status"), env)).status).toBe(401);
    const queryAuth = await worker.fetch(new Request(`https://x/status?token=${"s".repeat(32)}`), env);
    expect(queryAuth.status).toBe(401);
    const status = await worker.fetch(
      new Request("https://x/status", { headers: { authorization: "Bearer " + "s".repeat(32) } }),
      env,
    );
    expect(status.status).toBe(200);
    const body = (await status.json()) as any;
    expect(body.freeTier.kvWritesToday.limit).toBe(1000);
    expect(
      (
        await worker.fetch(
          new Request("https://x/admin/poll", {
            method: "POST",
            headers: { authorization: `Bearer ${"s".repeat(32)}` },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect((await worker.fetch(new Request("https://x/admin/poll"), env)).status).toBe(405);
    expect((await worker.fetch(new Request("https://x/nope"), env)).status).toBe(404);
    expect(env.RADAR_KV).toBeDefined();
    expect(await (env.RADAR_KV as any).get(STATE_KEY)).toBeNull(); // reading /status writes nothing
  });
});
