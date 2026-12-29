import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { _resetIsolateMemory, runPoll } from "../src/poll";
import { CONFIG_KEY, freshState, STATE_KEY } from "../src/state";
import { crSnap, drSnap, FakeKV, idAt, T } from "./helpers";

class SettingsKV extends FakeKV {
  unavailable = true;
  configReads = 0;

  override async get(key: string, type?: string) {
    if (key === CONFIG_KEY) {
      this.configReads++;
      if (this.unavailable) throw new Error("private diagnostic from storage");
    }
    return super.get(key, type);
  }
}

function setup() {
  const kv = new SettingsKV();
  const env = {
    RADAR_KV: kv as unknown as KVNamespace,
    STATUS_TOKEN: "s".repeat(32),
    ADMIN_TOKEN: "a".repeat(32),
    NTFY_TOPIC: "local-test",
  };
  // Stub the Worker entry points as well as direct polls, including the failing baseline.
  const network = vi.fn(async () => new Response(JSON.stringify({ tweets: [], events: [] })));
  vi.stubGlobal("fetch", network);
  const request = (path: string, token?: string) =>
    worker.fetch(
      new Request(`https://test.invalid${path}`, {
        method: path === "/status" ? "GET" : "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
      env,
    );
  return { kv, env, network, request };
}

afterEach(() => {
  vi.unstubAllGlobals();
  _resetIsolateMemory();
});

describe("reading live settings", () => {
  it("stops before fetching, delivering a due heartbeat or writing when the pause cannot be read", async () => {
    const { env, kv, network } = setup();
    const now = T("2026-12-28T15:00:00Z");
    kv.store.set(CONFIG_KEY, JSON.stringify({ paused: true }));
    kv.store.set(STATE_KEY, JSON.stringify({ ...freshState(now), heartbeatDate: "2026-12-27" }));
    const sender = vi.fn(async () => ({ ok: true, status: 200 }));
    const poll = () => runPoll({ env, now, sender });
    await expect(poll()).rejects.toThrow(/^settings unavailable$/);
    expect(network).not.toHaveBeenCalled();
    expect(sender).not.toHaveBeenCalled();
    expect(kv.puts).toBe(0);

    kv.unavailable = false;
    expect((await poll()).paused).toBe(true);
    expect(network).not.toHaveBeenCalled();
    expect(sender).not.toHaveBeenCalled();
  });

  it("honours quiet hours on recovery and uses defaults when the entry is deleted", async () => {
    const { kv, env } = setup();
    kv.store.set(CONFIG_KEY, JSON.stringify({ quietStart: "13:00", quietEnd: "18:00" }));
    const now = T("2026-12-28T15:00:00Z"); // 16:00 Rome
    const tweets = [{ id: idAt("2026-12-28T09:00:00Z"), text: "Global reset tomorrow at 4pm PT" }];
    const sender = vi.fn(async () => ({ ok: true, status: 200 }));
    const poll = () => runPoll({ env, now, sender, snapshots: [crSnap({ now, tweets }), drSnap({ now })] });
    await expect(poll()).rejects.toThrow(/^settings unavailable$/);
    kv.unavailable = false;
    expect((await poll()).decisions[0].action).toBe("deferred_quiet_hours");
    expect(sender).not.toHaveBeenCalled();
    await kv.delete(CONFIG_KEY);
    expect((await poll()).decisions[0].action).toBe("send_new");
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it("surfaces the failure to the scheduler and resumes normal polling on the next invocation", async () => {
    const { env, kv, network } = setup();
    const tick = () => worker.scheduled({} as ScheduledController, env, {} as ExecutionContext);
    await expect(tick()).rejects.toThrow(/^settings unavailable$/);
    expect(network).not.toHaveBeenCalled();
    expect(kv.puts).toBe(0);
    kv.unavailable = false;
    await tick();
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("keeps malformed settings out of diagnostics and distinguishes unrelated state errors", async () => {
    const { env, kv, request } = setup();
    kv.unavailable = false;
    kv.store.set(CONFIG_KEY, "broken settings");
    const unavailable = await request("/status", env.STATUS_TOKEN);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "settings unavailable" });
    await kv.delete(CONFIG_KEY);
    kv.store.set(STATE_KEY, "broken state");
    await expect(request("/status", env.STATUS_TOKEN)).rejects.toThrow(SyntaxError);
  });

  for (const path of ["/status", "/admin/poll"]) {
    it(`authenticates before reading settings and reports a sanitized failure on ${path}`, async () => {
      const { kv, request, network, env } = setup();
      expect((await request(path)).status).toBe(401);
      expect(kv.configReads).toBe(0);
      const token = path === "/status" ? env.STATUS_TOKEN : env.ADMIN_TOKEN;
      const response = await request(path, token);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "settings unavailable" });
      expect(kv.puts).toBe(0);
      expect(network).not.toHaveBeenCalled();

      kv.unavailable = false;
      kv.store.set(CONFIG_KEY, JSON.stringify({ paused: true }));
      const restored = await request(path, token);
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({ paused: true });
    });
  }

  it("keeps the explicit test push independent of automatic polling settings", async () => {
    const { kv, env, request, network } = setup();
    const response = await request("/admin/test-push", env.ADMIN_TOKEN);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sent: true, channels: ["ntfy"] });
    expect(kv.configReads).toBe(0);
    expect(network).toHaveBeenCalledTimes(1);
  });
});
