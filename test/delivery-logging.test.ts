import { afterEach, describe, expect, it, vi } from "vitest";
import { formatSimple } from "../src/format";
import worker from "../src/index";
import { fanOut, type Sender } from "../src/ntfy";
import { _resetIsolateMemory, runPoll } from "../src/poll";
import { crSnap, drSnap, FakeKV, idAt, T } from "./helpers";

const marker = "private-test-marker";
const ok = async () => ({ ok: true, status: 200 });
const failed = async () => ({ ok: false, status: 503, error: marker });
const rejected = async () => {
  throw new Error(marker);
};

function captureLogs() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  return {
    warnings: () => warn.mock.calls.map(([line]) => JSON.parse(line)),
    all: () => JSON.stringify([warn.mock.calls, log.mock.calls]),
  };
}

function setup(sender: Sender) {
  const kv = new FakeKV();
  const env = { RADAR_KV: kv as unknown as KVNamespace };
  const tweets = [{ id: idAt("2026-12-28T09:00:00Z"), text: "Global reset today at 10am PT" }];
  const poll = (minute: number) => {
    _resetIsolateMemory();
    const now = new Date(T("2026-12-28T17:00:00Z").getTime() + minute * 60_000);
    return runPoll({ env, now, sender, snapshots: [crSnap({ now, tweets }), drSnap({ now })] });
  };
  return { kv, poll, ...captureLogs() };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetIsolateMemory();
});

describe("delivery diagnostics", () => {
  it.each([
    { channel: "ntfy", kind: "fails", send: failed, status: 503 },
    { channel: "telegram", kind: "rejects", send: rejected, status: 0 },
    {
      channel: "ntfy",
      kind: "rejects with an unprintable value",
      send: async () => {
        throw Object.create(null);
      },
      status: 0,
    },
    {
      channel: "telegram",
      kind: "throws",
      send: () => {
        throw new Error(marker);
      },
      status: 0,
    },
  ])("warns once when $channel $kind and the other channel succeeds", async ({ channel, send, status }) => {
    const good = vi.fn(ok);
    const bad = vi.fn(send);
    const { poll, kv, warnings, all } = setup(
      fanOut([
        { name: "telegram", send: channel === "telegram" ? bad : good },
        { name: "ntfy", send: channel === "ntfy" ? bad : good },
      ]),
    );
    const first = await poll(0);
    expect(first.pushes[0].ok).toBe(true);
    expect((await poll(1)).pushes).toHaveLength(0);
    expect(good).toHaveBeenCalledTimes(1);
    expect(bad).toHaveBeenCalledTimes(1);
    expect(kv.puts).toBe(2); // existing reservation and final save only
    expect(warnings()).toEqual([{ msg: "partial push failure", failed: [{ channel, status }] }]);
    expect(all()).not.toContain(marker);
    expect(all()).not.toContain(first.pushes[0].title);
  });

  it("only logs known channel names and HTTP status codes", async () => {
    const { warnings, all } = captureLogs();
    const send = fanOut([
      { name: "telegram", send: ok },
      { name: "ntfy", send: failed },
      { name: marker, send: async () => ({ ok: false, status: 123456, error: marker }) },
    ]);
    const result = await send(formatSimple(marker, [marker], 3, []));
    expect(result).toEqual({
      ok: true,
      status: 200,
      error: `ntfy: 503 ${marker}; ${marker}: 123456 ${marker}`,
    });
    expect(warnings()).toEqual([
      {
        msg: "partial push failure",
        failed: [
          { channel: "ntfy", status: 503 },
          { channel: "unknown", status: 0 },
        ],
      },
    ]);
    expect(all()).not.toContain(marker);
  });

  it("retries total failures and stays quiet on complete success", async () => {
    const telegram = vi.fn(ok).mockImplementationOnce(failed);
    const ntfy = vi.fn(ok).mockImplementationOnce(rejected);
    const { poll, warnings, all } = setup(
      fanOut([
        { name: "telegram", send: telegram },
        { name: "ntfy", send: ntfy },
      ]),
    );
    const first = await poll(0);
    expect(first.pushes[0].ok).toBe(false);
    expect((await poll(1)).pushes[0].ok).toBe(true);
    expect((await poll(2)).pushes).toHaveLength(0);
    expect(telegram).toHaveBeenCalledTimes(2);
    expect(ntfy).toHaveBeenCalledTimes(2);
    expect(all()).not.toContain(marker);
    expect(all()).not.toContain(first.pushes[0].title);
    expect(warnings()).toEqual([{ msg: "push failed", status: 503 }]);
  });

  it("redacts credentials echoed by the provider in the test response and logs", async () => {
    const { warnings, all } = captureLogs();
    const env = {
      RADAR_KV: new FakeKV() as unknown as KVNamespace,
      ADMIN_TOKEN: "a".repeat(32),
      TELEGRAM_BOT_TOKEN: marker,
      TELEGRAM_CHAT_ID: marker,
      NTFY_TOPIC: marker,
    };
    const transport = vi.fn(async (url: string) =>
      String(url).includes("api.telegram.org") ? new Response(marker, { status: 403 }) : new Response("{}"),
    );
    vi.stubGlobal("fetch", transport);
    const response = await worker.fetch(
      new Request("https://test.invalid/admin/test-push", {
        method: "POST",
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      sent: true,
      channels: ["telegram", "ntfy"],
      status: 200,
      error: "telegram: 403 <token>",
    });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(warnings()).toEqual([
      { msg: "partial push failure", failed: [{ channel: "telegram", status: 403 }] },
    ]);
    expect(all()).not.toContain(marker);
  });
});
