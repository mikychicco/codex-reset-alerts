import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { _resetIsolateMemory } from "../src/poll";
import { FakeKV, idAt, T } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  _resetIsolateMemory();
});

it("respects the per-key KV write interval even when a channel fails immediately", async () => {
  const start = T("2026-12-28T17:00:00Z");
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const puts: number[] = [];
  class LimitedKV extends FakeKV {
    override async put(key: string, value: string) {
      const now = Date.now();
      puts.push(now);
      if (now - (puts.at(-2) ?? 0) < 1000) throw new Error("writes too close");
      return super.put(key, value);
    }
  }
  const store = new LimitedKV();
  const env = {
    RADAR_KV: store as unknown as KVNamespace,
    ADMIN_TOKEN: "a".repeat(32),
    NTFY_TOPIC: "test-only",
  };
  const id = idAt("2026-12-28T12:00:00Z");
  let deliveries = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.startsWith("https://ntfy.sh/")) {
      deliveries++;
      return new Response("", { status: deliveries === 1 ? 403 : 200 });
    }
    return new Response(
      JSON.stringify({
        events: [],
        tweets: [{ id, text: "Global reset today at 10am PT", tibo_lane: "reset_related" }],
      }),
    );
  });
  const first = worker.scheduled({} as ScheduledController, env, {} as ExecutionContext);
  await vi.advanceTimersByTimeAsync(2000);
  await first;
  expect(puts).toHaveLength(2);
  expect(puts[1] - puts[0]).toBeGreaterThanOrEqual(1000);
  vi.setSystemTime(start.getTime() + 60_000);
  const second = worker.fetch(
    new Request("https://example.test/admin/poll", {
      method: "POST",
      headers: { authorization: "Bearer " + env.ADMIN_TOKEN },
    }),
    env,
  );
  await vi.advanceTimersByTimeAsync(2000);
  const result = await second;
  expect(await result.json()).toMatchObject({ wrote: true, pushes: [{ ok: true }] });
  expect(deliveries).toBe(2);
  expect(puts).toHaveLength(4);
  expect(puts[3] - puts[2]).toBeGreaterThanOrEqual(1000);
});
