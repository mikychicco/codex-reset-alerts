// Cloudflare Worker entry: cron poller + a few HTTP routes.
//   GET  /            public, says what this is (no data)
//   GET  /status      read-only JSON, needs STATUS_TOKEN (Bearer header)
//   POST /admin/poll  run one poll now, needs ADMIN_TOKEN
//   POST /admin/test-push?type=test|short|window|banked|landed|conflict|heartbeat  needs ADMIN_TOKEN

import type { Verdict } from "./classify";
import { buildConfig, type Env } from "./config";
import { formatAlert, formatSimple, LINKS, type PushMessage } from "./format";
import { fanOut, ntfySender, type Sender } from "./ntfy";
import { telegramSender } from "./telegram";
import { loadOverrides, runPoll, SettingsUnavailable } from "./poll";
import { appendLog, loadState, saveState, shouldWrite, WRITE_BUDGET_HARD } from "./state";
import { HOUR, localHHMM, localLabel } from "./time";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function settingsError(error: unknown): Response {
  if (error instanceof SettingsUnavailable) return json({ error: error.message }, 503);
  throw error;
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

export function authorized(req: Request, secret: string | undefined): boolean {
  if (!secret || secret.length < 16) return false;
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  return safeEqual(bearer, secret);
}

/** Names of the push channels whose secrets are set. */
export function channelsOf(env: Env): string[] {
  const out: string[] = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) out.push("telegram");
  if (env.NTFY_TOPIC) out.push("ntfy");
  return out;
}

export function senderFor(env: Env, fetcher: typeof fetch = fetch): Sender {
  const channels: Array<{ name: string; send: Sender }> = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)
    channels.push({
      name: "telegram",
      send: telegramSender(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, fetcher),
    });
  if (env.NTFY_TOPIC)
    channels.push({ name: "ntfy", send: ntfySender(buildConfig(env).ntfyServer, env.NTFY_TOPIC, fetcher) });
  return fanOut(channels);
}

export function sampleVerdict(type: string, now: Date): Verdict {
  const id = "2134162240869916889";
  const base: Verdict = {
    key: `test:${type}`,
    category: "BURN_WINDOW_OPEN",
    postId: id,
    postIds: [id],
    announced_at: now.toISOString(),
    reset_at: new Date(now.getTime() + 6 * HOUR).toISOString(),
    deadline_at: new Date(now.getTime() + 10 * HOUR).toISOString(),
    precision: "by",
    phrase: "sample window",
    confidence: "medium",
    stances: { "codex-reset": "reset", didreset: "lagging" },
    reasons: ["TEST"],
    text: "TEST",
    url: `https://x.com/thsottiaux/status/${id}`,
  };
  switch (type) {
    case "short":
      return {
        ...base,
        category: "BURN_NOW_SHORT_FUSE",
        reset_at: new Date(now.getTime() + 2.5 * HOUR).toISOString(),
        deadline_at: new Date(now.getTime() + 6.5 * HOUR).toISOString(),
      };
    case "banked":
      return {
        ...base,
        category: "BANKED_DO_NOT_BURN",
        reset_at: null,
        deadline_at: null,
        precision: null,
        phrase: null,
        stances: { "codex-reset": "banked", didreset: "banked" },
        confidence: "high",
      };
    case "landed":
      return { ...base, category: "ALREADY_LANDED", reasons: ["completion post 1 at x"] };
    case "conflict":
      return {
        ...base,
        category: "CONFLICT",
        stances: { "codex-reset": "reset", didreset: "banked" },
        confidence: "low",
        reasons: ["didreset files it as banked"],
      };
    default:
      return base;
  }
}

async function statusBody(env: Env, now: Date) {
  const state = await loadState(env.RADAR_KV, now);
  const overrides = await loadOverrides(env.RADAR_KV);
  const cfg = buildConfig(env, overrides);
  const pollsPerDay = Math.round(1440 / cfg.pollIntervalMin);
  return {
    now: now.toISOString(),
    dataSources: [LINKS.codexReset, LINKS.didreset],
    paused: cfg.paused,
    config: {
      timeZone: cfg.decide.timeZone,
      quietHours: `${cfg.decide.quietStart}-${cfg.decide.quietEnd}`,
      heartbeat: cfg.heartbeatAt,
      shortFuseHours: cfg.classify.shortFuseHours,
      vagueLeadHours: cfg.classify.timing.vagueLeadHours,
      overridesFromKv: overrides,
    },
    channels: channelsOf(env),
    lastPollAt: state.lastPollAt,
    lastPollLocal: state.lastPollAt ? localHHMM(new Date(state.lastPollAt), cfg.decide.timeZone) : null,
    note: "lastPollAt is saved periodically and can lag by 10 minutes on a quiet day",
    polls: state.polls,
    health: state.health,
    didresetLagging: state.didresetLagging,
    active: state.active,
    records: state.records,
    freeTier: {
      workerRequestsPerDay: { used_estimate: pollsPerDay, limit: 100000 },
      kvReadsPerDay: { used_estimate: pollsPerDay * 2, limit: 100000 },
      kvWritesToday: {
        used: state.kv.day === now.toISOString().slice(0, 10) ? state.kv.writes : 0,
        limit: 1000,
        selfLimit: WRITE_BUDGET_HARD,
      },
      subrequestsPerPoll: { used: "2 (3 if didreset JSON fails), plus pushes", limit: 50 },
      cronTriggers: { used: 1, limit: 5 },
    },
    log: [...state.log].reverse(),
  };
}

// Workers KV allows one write per second per key. Leave a small margin.
// https://developers.cloudflare.com/kv/platform/limits/
function poll(env: Env, now: Date) {
  return runPoll({ env, now, sender: senderFor(env), minWriteIntervalMs: 1050 });
}

export default {
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await poll(env, new Date());
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const now = new Date();

    if (url.pathname === "/" && req.method === "GET") {
      return new Response(
        "Codex Reset Alerts. Independent project. Data: codex-reset.com (https://codex-reset.com/) and didreset.com (https://didreset.com/).\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    if (url.pathname === "/status" && req.method === "GET") {
      if (!authorized(req, env.STATUS_TOKEN)) return json({ error: "unauthorized" }, 401);
      return statusBody(env, now).then((body) => json(body), settingsError);
    }

    if (url.pathname.startsWith("/admin/")) {
      if (req.method !== "POST") return json({ error: "use POST" }, 405);
      if (!authorized(req, env.ADMIN_TOKEN)) return json({ error: "unauthorized" }, 401);

      if (url.pathname === "/admin/poll") {
        return poll(env, now).then(
          (r) =>
            json({
              paused: r.paused,
              sources: r.sources,
              dataSources: [LINKS.codexReset, LINKS.didreset],
              notable: r.verdicts.filter((v) => v.category !== "IGNORE"),
              decisions: r.decisions,
              pushes: r.pushes,
              wrote: r.wrote,
            }),
          settingsError,
        );
      }

      if (url.pathname === "/admin/test-push") {
        const zone = buildConfig(env).decide.timeZone;
        const type = url.searchParams.get("type") ?? "test";
        let msg: PushMessage;
        if (type === "test") {
          msg = formatSimple(
            "Radar test push",
            ["If you can read this, alerts reach your phone.", `Sent ${localLabel(now, now, zone)}.`],
            3,
            ["test_tube"],
          );
        } else if (type === "heartbeat") {
          msg = formatSimple(
            `TEST Radar OK, last poll ${localHHMM(now, zone)}`,
            ["codex-reset ok · didreset ok · no reset announced"],
            1,
            ["satellite"],
          );
        } else {
          msg = formatAlert(sampleVerdict(type, now), now, { timeZone: zone });
          msg.title = `TEST ${msg.title}`;
        }
        const r = await senderFor(env)(msg);
        const state = await loadState(env.RADAR_KV, now);
        appendLog(state, {
          at: now.toISOString(),
          key: `test:${type}`,
          category: "TEST",
          action: r.ok ? "sent" : "failed",
          note: msg.title,
        });
        if (shouldWrite(state, "hard", now)) await saveState(env.RADAR_KV, state, now);
        return json({
          sent: r.ok,
          channels: channelsOf(env),
          status: r.status,
          error: r.error,
          title: msg.title,
          message: msg.message,
          priority: msg.priority,
        });
      }
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
