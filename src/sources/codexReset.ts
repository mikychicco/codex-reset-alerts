// codex-reset.com adapter. Documented public GET routes only:
//   /api/feed      Tibo's posts (tweets[], radar_context[]) + timeline rows (events[])
//   /api/forecast  latest_alert (Watch / Reset), official_signal, last_reset_at
// Docs: https://codex-reset.com/developers  (poll at most once a minute).

import { snowflakeTime } from "../time";
import type { NormEvent, SourceSnapshot, WatchSignal } from "../types";

export const CODEX_RESET_BASE = "https://codex-reset.com";

type Json = Record<string, any>;

const postIdFromUrl = (url: unknown): string | null => {
  if (typeof url !== "string") return null;
  const m = /status\/(\d{10,25})/.exec(url);
  return m ? m[1] : null;
};

function postTime(id: string, fallback: unknown): string {
  const t = snowflakeTime(id);
  if (t) return t.toISOString();
  const d = typeof fallback === "string" ? new Date(fallback) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : new Date(0).toISOString();
}

const WATCH_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Missing bounds are allowed. Supplied times must be absolute and in chronological order. */
function validWindow(watch: WatchSignal, events: NormEvent[]): boolean {
  let previous = -Infinity;
  for (const value of [watch.startAt, watch.targetAt, watch.endAt]) {
    if (value === null) continue;
    if (typeof value !== "string" || !WATCH_TIME.test(value)) return false;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < previous) return false;
    // Date.parse rolls some impossible dates (like February 30) into the next month.
    if (new Date(value.slice(0, 10)).getUTCDate() !== Number(value.slice(8, 10))) return false;
    previous = ms;
  }
  // A window can open before publication, but its deadline must not predate the post.
  const deadline = watch.targetAt ?? watch.endAt;
  if (!deadline || !watch.postId) return true;
  const post = events.find((e) => e.id === watch.postId);
  const published = post ? Date.parse(post.announced_at) : snowflakeTime(watch.postId)?.getTime();
  return published === undefined || Date.parse(deadline) >= published;
}

export function normalizeCodexReset(feed: Json, forecast: Json | null, fetchedAt: Date): SourceSnapshot {
  if (!feed || !Array.isArray(feed.tweets) || !Array.isArray(feed.events)) {
    throw new Error("codex-reset feed: missing tweets[] or events[]");
  }
  const events: NormEvent[] = [];
  for (const t of feed.tweets as Json[]) {
    if (typeof t?.id !== "string" || typeof t?.text !== "string") continue;
    events.push({
      source: "codex-reset",
      id: t.id,
      kind: String(t.tibo_lane ?? "reset_related"),
      announced_at: postTime(t.id, t.at),
      reset_at: null,
      scope: "unknown",
      text: t.text,
      url: typeof t.url === "string" ? t.url : null,
      role: "post",
      bankedState: typeof t.banked_state === "string" ? t.banked_state : null,
    });
  }
  for (const t of (feed.radar_context ?? []) as Json[]) {
    if (typeof t?.id !== "string" || typeof t?.text !== "string") continue;
    events.push({
      source: "codex-reset",
      id: t.id,
      kind: "context",
      announced_at: postTime(t.id, t.at),
      reset_at: null,
      scope: "unknown",
      text: t.text,
      url: typeof t.url === "string" ? t.url : null,
      role: "context",
    });
  }
  for (const e of feed.events as Json[]) {
    if (typeof e?.id !== "string") continue;
    const group = String(e.group ?? e.type ?? "unknown");
    const id = postIdFromUrl(e.url) ?? e.id;
    events.push({
      source: "codex-reset",
      id,
      kind: group,
      announced_at: postTime(id, e.announced_at),
      reset_at: null,
      // A reset row "counts as a verified global reset" (documented `confirmed`).
      scope: group === "reset" && e.confirmed === true ? "global" : "unknown",
      text: String(e.text ?? e.summary ?? ""),
      url: typeof e.url === "string" ? e.url : null,
      role: "row",
      observedAt:
        !forecast &&
        e.group === "reset" &&
        typeof e.announced_at === "string" &&
        (e.announcement_state === "announced" || e.confirmed === true)
          ? e.announced_at
          : undefined,
      bankedState: typeof e.banked_state === "string" ? e.banked_state : null,
      verified: e.confirmed === true,
    });
  }

  let watch: WatchSignal | null = null;
  let lastResetAt: string | null = null;
  let prob24: number | null = null;
  let contextState: string | null = null;
  if (forecast) {
    const a = forecast.latest_alert as Json | null;
    if (a && a.kind === "watch") {
      const w = (a.window ?? null) as Json | null;
      watch = {
        postId: postIdFromUrl(a.url) ?? (typeof a.id === "string" && /^\d+$/.test(a.id) ? a.id : null),
        active: a.state === "active",
        targetAt: w?.target_at ?? w?.end_at ?? null,
        startAt: w?.start_at ?? null,
        endAt: w?.end_at ?? null,
        score: typeof a.score === "number" ? a.score : null,
        summary: String(a.summary ?? ""),
      };
    } else if (forecast.official_signal && typeof forecast.official_signal === "object") {
      // official_signal = "the currently active Watch only" (shape undocumented).
      const o = forecast.official_signal as Json;
      watch = {
        postId: postIdFromUrl(o.url) ?? null,
        active: true,
        targetAt: o.window?.target_at ?? o.target_at ?? null,
        startAt: o.window?.start_at ?? null,
        endAt: o.window?.end_at ?? null,
        score: typeof o.score === "number" ? o.score : null,
        summary: String(o.summary ?? o.label ?? ""),
      };
    }
    lastResetAt = typeof forecast.last_reset_at === "string" ? forecast.last_reset_at : null;
    if (a && a.kind === "reset" && typeof a.observed_at === "string") {
      if (!lastResetAt || a.observed_at > lastResetAt) lastResetAt = a.observed_at;
    }
    prob24 =
      typeof forecast.probabilities?.rounded_24h === "number" ? forecast.probabilities.rounded_24h : null;
    contextState = typeof forecast.context?.state === "string" ? forecast.context.state : null;
  } else {
    // Feed-only mode (one request per minute). Documented equivalents:
    // feed.signal = the current headline signal; a landed reset = a reset row
    // with announcement_state "announced" (or confirmed).
    const sig = feed.signal;
    if (sig && typeof sig === "object") {
      const o = sig as Json;
      const w = (o.window ?? null) as Json | null;
      watch = {
        postId: postIdFromUrl(o.url) ?? (typeof o.id === "string" && /^\d+$/.test(o.id) ? o.id : null),
        active: o.state === undefined || o.state === "active",
        targetAt: w?.target_at ?? o.target_at ?? w?.end_at ?? null,
        startAt: w?.start_at ?? null,
        endAt: w?.end_at ?? null,
        score: typeof o.score === "number" ? o.score : null,
        summary: String(o.summary ?? o.label ?? ""),
      };
      if (o.kind === "reset") watch = null;
    }
    for (const e of events) {
      if (e.observedAt && (!lastResetAt || e.observedAt > lastResetAt)) lastResetAt = e.observedAt;
    }
  }

  // An active Watch also votes for a reset. Drop an invalid one, keep a genuinely untimed hint.
  if (watch && !validWindow(watch, events)) watch = null;
  return {
    source: "codex-reset",
    ok: true,
    via: forecast ? "feed+forecast" : "feed",
    fetchedAt: fetchedAt.toISOString(),
    events,
    lastResetAt,
    watch,
    prob24,
    contextState,
  };
}
