// Push via ntfy.sh, published as JSON to the server root (avoids header encoding issues).

import type { PushMessage } from "./format";

export type Sender = (msg: PushMessage) => Promise<{ ok: boolean; status: number; error?: string }>;

/** Only HTTP status codes belong in delivery logs. Zero means no HTTP response. */
export const deliveryStatus = (status: number) =>
  Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;

export function ntfySender(server: string, topic: string, fetcher: typeof fetch = fetch): Sender {
  const url = server.replace(/\/+$/, "") + "/";
  return async (msg) => {
    const body = JSON.stringify({
      topic,
      title: msg.title,
      message: msg.message,
      priority: msg.priority,
      tags: msg.tags,
      click: msg.click,
      actions: msg.actions,
    });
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
        last = {
          ok: false,
          status: res.status,
          error: (await res.text()).split(topic).join("<topic>").slice(0, 200),
        };
        if (res.status < 500 && res.status !== 429) break;
      } catch (e) {
        last = { ok: false, status: 0, error: channelError(e).split(topic).join("<topic>") };
      }
    }
    return last;
  };
}

// Even converting a rejected value to text can throw. Keep other channels' results intact.
function channelError(reason: unknown): string {
  try {
    return String(reason);
  } catch {
    return "channel failed";
  }
}

/**
 * Send to every channel at once. Delivered if at least one channel took it, so
 * a broken channel never makes the radar repeat an alert on the next minute.
 */
export function fanOut(channels: Array<{ name: string; send: Sender }>): Sender {
  if (channels.length === 0)
    return async () => ({
      ok: false,
      status: 0,
      error: "no channel configured (set TELEGRAM_* or NTFY_TOPIC)",
    });
  return async (msg) => {
    const results = await Promise.all(
      channels.map(async (channel) => {
        try {
          return { name: channel.name, r: await channel.send(msg) };
        } catch (e) {
          return { name: channel.name, r: { ok: false, status: 0, error: channelError(e) } };
        }
      }),
    );
    const ok = results.some((x) => x.r.ok);
    const failed = results.filter((x) => !x.r.ok);
    if (ok && failed.length) {
      // The detailed error stays in the sender result. Never log provider text or destinations.
      console.warn(
        JSON.stringify({
          msg: "partial push failure",
          failed: failed.map(({ name, r }) => ({
            channel: name === "telegram" || name === "ntfy" ? name : "unknown",
            status: deliveryStatus(r.status),
          })),
        }),
      );
    }
    const error = failed.length
      ? failed.map((x) => `${x.name}: ${x.r.status} ${x.r.error ?? ""}`.trim()).join("; ")
      : undefined;
    return { ok, status: results.find((x) => x.r.ok)?.r.status ?? results[0].r.status, error };
  };
}
