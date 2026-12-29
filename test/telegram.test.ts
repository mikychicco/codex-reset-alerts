import { describe, expect, it } from "vitest";
import type { Env } from "../src/config";
import { formatAlert, formatSimple } from "../src/format";
import { channelsOf, sampleVerdict, senderFor } from "../src/index";
import { fanOut } from "../src/ntfy";
import { telegramBody, telegramSender } from "../src/telegram";
import { T } from "./helpers";

const now = T("2026-12-28T16:00:00Z");

describe("Telegram message", () => {
  it("bold title, escaped body, link buttons, no preview", () => {
    const msg = formatAlert(sampleVerdict("short", now), now);
    msg.message += "\n<script> & co";
    const b = telegramBody("123", msg) as any;
    expect(b.chat_id).toBe("123");
    expect(b.parse_mode).toBe("HTML");
    expect(b.text.startsWith(`<b>${msg.title.replace(/&/g, "&amp;")}</b>\n`)).toBe(true);
    expect(b.text).toContain("&lt;script&gt; &amp; co");
    expect(b.disable_notification).toBe(false);
    expect(b.link_preview_options).toEqual({ is_disabled: true });
    expect(b.reply_markup.inline_keyboard[0].map((x: any) => x.url)).toEqual(msg.actions.map((a) => a.url));
  });

  it("the heartbeat (priority 1) arrives silently", () => {
    const b = telegramBody("1", formatSimple("Radar OK, last poll 09:00", ["ok"], 1, [])) as any;
    expect(b.disable_notification).toBe(true);
  });

  it("posts JSON to the bot URL and hides the token in network errors", async () => {
    const seen: string[] = [];
    const ok = telegramSender("TOKEN123", "9", (async (u: any) => {
      seen.push(String(u));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
    expect((await ok(formatSimple("t", ["x"], 3, []))).ok).toBe(true);
    expect(seen).toEqual(["https://api.telegram.org/botTOKEN123/sendMessage"]);
    const bad = telegramSender("TOKEN123", "9", (async (u: any) => {
      throw new Error(`connect failed ${u}`);
    }) as typeof fetch);
    const r = await bad(formatSimple("t", ["x"], 3, []));
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain("TOKEN123");
  });
});

describe("several channels", () => {
  const msg = formatSimple("t", ["x"], 3, []);
  it("delivered if at least one channel took it; the failure is still reported", async () => {
    const s = fanOut([
      { name: "telegram", send: async () => ({ ok: true, status: 200 }) },
      { name: "ntfy", send: async () => ({ ok: false, status: 503, error: "down" }) },
    ]);
    const r = await s(msg);
    expect(r.ok).toBe(true);
    expect(r.error).toBe("ntfy: 503 down");
  });
  it("not delivered when every channel fails, or none is configured", async () => {
    expect((await fanOut([{ name: "ntfy", send: async () => ({ ok: false, status: 500 }) }])(msg)).ok).toBe(
      false,
    );
    expect((await fanOut([])(msg)).ok).toBe(false);
  });
  it("uses Telegram only when both its secrets are set", async () => {
    const kv = {} as KVNamespace;
    expect(channelsOf({ RADAR_KV: kv, TELEGRAM_BOT_TOKEN: "x" } as Env)).toEqual([]);
    expect(
      channelsOf({ RADAR_KV: kv, TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "1", NTFY_TOPIC: "t" } as Env),
    ).toEqual(["telegram", "ntfy"]);
    const hosts: string[] = [];
    const send = senderFor(
      { RADAR_KV: kv, TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "1", NTFY_TOPIC: "t" } as Env,
      (async (u: any) => {
        hosts.push(new URL(String(u)).host);
        return new Response("{}");
      }) as typeof fetch,
    );
    expect((await send(msg)).ok).toBe(true);
    expect(hosts.sort()).toEqual(["api.telegram.org", "ntfy.sh"]);
  });
});
