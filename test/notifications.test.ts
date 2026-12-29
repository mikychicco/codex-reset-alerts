import { expect, it } from "vitest";
import worker, { sampleVerdict } from "../src/index";
import { formatAlert, LINKS, type PushMessage } from "../src/format";
import { ntfySender } from "../src/ntfy";
import { runPoll, _resetIsolateMemory } from "../src/poll";
import { FakeKV, T, crSnap, drSnap, idAt } from "./helpers";

it("applies the recipient's clock to quiet hours, alerts, the daily heartbeat and status", async () => {
  _resetIsolateMemory();
  const env = {
    RADAR_KV: new FakeKV() as unknown as KVNamespace,
    TIME_ZONE: "America/New_York",
    STATUS_TOKEN: "s".repeat(32),
  };
  const sent: PushMessage[] = [];
  const poll = (iso: string, announce = false) => {
    const now = T(iso);
    const tweets = announce
      ? [{ id: idAt("2026-12-28T11:00:00Z"), text: "Global reset today at 4pm PT" }]
      : [];
    return runPoll({
      env,
      now,
      snapshots: [crSnap({ now, tweets }), drSnap({ now })],
      sender: async (msg) => {
        sent.push(msg);
        return { ok: true, status: 200 };
      },
    });
  };
  await poll("2026-12-28T04:30:00Z"); // 23:30, previous local day
  expect((await poll("2026-12-28T12:59:00Z", true)).decisions[0].action).toBe("deferred_quiet_hours");
  expect(sent).toHaveLength(0);
  await poll("2026-12-28T13:00:00Z", true);
  expect(sent.map((m) => m.title)).toEqual(["Reset announced · At 19:00 America/New_York (11h 0m left)"]);
  await poll("2026-12-28T14:00:00Z", true);
  expect(sent[1].title).toContain("last poll 09:00");
  await poll("2026-12-28T14:01:00Z", true);
  expect(sent).toHaveLength(2);
  const status = await worker.fetch(
    new Request("https://example.test/status", { headers: { authorization: "Bearer " + env.STATUS_TOKEN } }),
    env,
  );
  expect(await status.json()).toMatchObject({
    config: { timeZone: "America/New_York", quietHours: "00:00-08:00", heartbeat: "09:00" },
  });
});

it("distinguishes an elapsed deadline from a reported landing", () => {
  const now = new Date("2026-12-29T01:00:00Z");
  const landed = sampleVerdict("landed", now);
  expect(formatAlert(landed, now).title).toBe("Reset reported");
  const elapsed = formatAlert({ ...landed, reasons: ["deadline passed, presumed landed"] }, now);
  expect(elapsed.title).toBe("Reset window closed");
  expect(elapsed.message).toContain("without confirmation");
});

it("never forwards an untrusted feed URL as a phone action", () => {
  const now = new Date("2026-12-29T01:00:00Z");
  const alert = formatAlert(
    { ...sampleVerdict("short", now), postId: null, url: "https://other.invalid" },
    now,
  );
  expect(alert.click).toBe(LINKS.codexReset);
  expect(alert.actions.map((a) => a.url)).not.toContain("https://other.invalid");
});

it("does not accept an admin secret in a query string", async () => {
  const env = { RADAR_KV: new FakeKV() as unknown as KVNamespace, ADMIN_TOKEN: "a".repeat(32) };
  const response = await worker.fetch(
    new Request("https://example.test/admin/test-push?token=" + env.ADMIN_TOKEN, { method: "POST" }),
    env,
  );
  expect(response.status).toBe(401);
});

it("redacts a topic echoed by the notification service", async () => {
  const topic = "test-topic-marker";
  const send = ntfySender("https://example.test", topic, async () => new Response(topic, { status: 403 }));
  const now = T("2026-12-28T10:00:00Z");
  const res = await send(formatAlert(sampleVerdict("short", now), now));
  expect(res.error).toBe("<topic>");
});
