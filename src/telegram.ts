// Telegram Bot API delivery via sendMessage.

import type { PushMessage } from "./format";
import type { Sender } from "./ntfy";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The JSON body for sendMessage (exported for tests). */
export function telegramBody(chatId: string, msg: PushMessage): Record<string, unknown> {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text: `<b>${esc(msg.title)}</b>\n${esc(msg.message)}`,
    parse_mode: "HTML",
    // Heartbeats (priority 1) arrive silently; everything else rings.
    disable_notification: msg.priority <= 1,
    link_preview_options: { is_disabled: true },
  };
  if (msg.actions.length > 0) {
    body.reply_markup = { inline_keyboard: [msg.actions.map((a) => ({ text: a.label, url: a.url }))] };
  }
  return body;
}

export function telegramSender(token: string, chatId: string, fetcher: typeof fetch = fetch): Sender {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  return async (msg) => {
    const body = JSON.stringify(telegramBody(chatId, msg));
    let last = { ok: false, status: 0, error: "not sent" };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) return { ok: true, status: res.status };
        // Keep provider diagnostics short and redact the token if echoed.
        last = {
          ok: false,
          status: res.status,
          error: (await res.text()).split(token).join("<token>").slice(0, 200),
        };
        if (res.status < 500 && res.status !== 429) break;
      } catch (e) {
        // A network error message could include the URL, which holds the token.
        last = { ok: false, status: 0, error: String(e).split(token).join("<token>") };
      }
    }
    return last;
  };
}
