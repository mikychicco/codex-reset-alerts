import { expect, it, vi } from "vitest";
import { runPoll } from "../src/poll";
import { STATE_KEY } from "../src/state";
import { FakeKV, loadFixture, T } from "./helpers";

it("polls both saved feeds six times without repeat writes or alerts", async () => {
  const kv = new FakeKV();
  const env = { RADAR_KV: kv as unknown as KVNamespace };
  const feedTxt = JSON.stringify(loadFixture("codex-reset-feed.json"));
  const d = loadFixture("didreset-timeline.json");
  const didTxt = JSON.stringify({ ...d, events: d.events.slice(0, 50) });
  const fetcher: typeof fetch = async (input) =>
    new Response(String(input).includes("codex-reset") ? feedTxt : didTxt, {
      headers: { "content-type": "application/json" },
    });
  const out: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    for (let i = 0; i < 6; i++) {
      const now = new Date(T("2026-12-28T16:20:00Z").getTime() + i * 60_000);
      const c = process.cpuUsage();
      const result = await runPoll({ env, now, sender: async () => ({ ok: true, status: 200 }), fetcher });
      const u = process.cpuUsage(c);
      const size = Buffer.byteLength(kv.store.get(STATE_KEY) ?? "");
      out.push(`poll ${i}: cpu ${((u.user + u.system) / 1000).toFixed(2)} ms, state ${size} bytes`);
      expect(result.sources.map((s) => s.ok)).toEqual([true, true]);
      expect(result.pushes).toHaveLength(0);
    }
    expect(kv.puts).toBe(1);
  } finally {
    log.mockRestore();
  }
  // The default reporter hides console.log for passing tests.
  if (process.env.RADAR_PROFILE === "1") process.stdout.write(out.join("\n") + "\n");
});
