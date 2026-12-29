import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizeCodexReset } from "../src/sources/codexReset";
import { normalizeDidResetJson } from "../src/sources/didReset";
import { snowflakeTime } from "../src/time";
import type { SourceSnapshot } from "../src/types";

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(here, "fixtures", "replay");

const cache = new Map<string, string>();
const read = (name: string) => {
  if (!cache.has(name)) cache.set(name, readFileSync(join(FIXTURES, name), "utf8"));
  return cache.get(name)!;
};
export const loadFixture = (name: string): any => JSON.parse(read(name));
export const loadText = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

/** An X-style post id whose encoded time is `iso` (+ a sequence number). */
export function idAt(iso: string, seq = 0): string {
  const ms = BigInt(new Date(iso).getTime()) - 1288834974657n;
  return ((ms << 22n) + BigInt(seq)).toString();
}

export const T = (iso: string) => new Date(iso);

/** Minimal in-memory KVNamespace with put counting. */
export class FakeKV {
  store = new Map<string, string>();
  puts = 0;
  failPuts = false;
  /** Fail every put after this many successful ones (null = never). */
  failAfter: number | null = null;
  async get(key: string, type?: any): Promise<any> {
    const v = this.store.get(key);
    if (v === undefined) return null;
    return type === "json" || type?.type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string): Promise<void> {
    if (this.failPuts || (this.failAfter !== null && this.puts >= this.failAfter))
      throw new Error("KV put limit exceeded");
    this.puts += 1;
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list() {
    return { keys: [...this.store.keys()].map((name) => ({ name })), list_complete: true, cacheStatus: null };
  }
  async getWithMetadata(key: string) {
    return { value: await this.get(key), metadata: null };
  }
}

// ---------- synthetic source builders ----------

export interface Tweet {
  id: string;
  text: string;
  lane?: "reset_announcement" | "reset_related";
  banked_state?: string;
}

export function crSnap(opts: {
  now: Date;
  tweets?: Tweet[];
  context?: Array<{ id: string; text: string }>;
  rows?: Array<{
    id: string;
    group: string;
    summary: string;
    banked_state?: string;
    confirmed?: boolean;
    announced_at?: string;
  }>;
  lastResetAt?: string | null;
  watch?: { postId: string; target_at?: string; start_at?: string; state?: string; score?: number } | null;
  prob24?: number;
  contextState?: string;
}): SourceSnapshot {
  const at = (id: string) => (snowflakeTime(id) ?? opts.now).toISOString();
  const feed = {
    tweets: (opts.tweets ?? []).map((t) => ({
      id: t.id,
      text: t.text,
      at: at(t.id),
      url: `https://x.com/thsottiaux/status/${t.id}`,
      is_reply: false,
      tibo_lane: t.lane ?? "reset_announcement",
      explicit_reset_claim: false,
      ...(t.banked_state ? { banked_state: t.banked_state } : {}),
    })),
    radar_context: (opts.context ?? []).map((c) => ({
      id: c.id,
      text: c.text,
      at: at(c.id),
      url: `https://x.com/thsottiaux/status/${c.id}`,
      display_kind: "context",
      visibility_only: true,
    })),
    events: (opts.rows ?? []).map((r) => ({
      id: r.id,
      date: at(r.id).slice(0, 10),
      type: r.group,
      group: r.group,
      summary: r.summary,
      url: `https://x.com/thsottiaux/status/${r.id}`,
      announced_at: r.announced_at ?? at(r.id),
      confirmed: r.confirmed ?? true,
      banked_grant: r.group === "credits",
      ...(r.banked_state ? { banked_state: r.banked_state } : {}),
    })),
  };
  const forecast = {
    updated_at: opts.now.toISOString(),
    probabilities: { rounded_24h: opts.prob24 ?? 10, rounded_48h: 20 },
    confidence: "medium",
    last_reset_at: opts.lastResetAt ?? null,
    official_signal: null,
    context: { state: opts.contextState ?? "QUIET" },
    latest_alert: opts.watch
      ? {
          id: opts.watch.postId,
          kind: "watch",
          state: opts.watch.state ?? "active",
          source_at: at(opts.watch.postId),
          summary: "watch",
          url: `https://x.com/thsottiaux/status/${opts.watch.postId}`,
          score: opts.watch.score ?? 93,
          window: opts.watch.target_at
            ? {
                label: "x",
                start_at: opts.watch.start_at ?? opts.watch.target_at,
                end_at: opts.watch.target_at,
                time_zone: "America/Los_Angeles",
                target_at: opts.watch.target_at,
              }
            : null,
          corrected: false,
        }
      : null,
  };
  return normalizeCodexReset(feed, forecast, opts.now);
}

export function drSnap(opts: {
  now: Date;
  events?: Array<{ id: string; kind: string; summary: string; scope?: string; effectiveAt?: string | null }>;
}): SourceSnapshot {
  return normalizeDidResetJson(
    {
      provider: "codex",
      updatedAt: opts.now.toISOString(),
      events: (opts.events ?? []).map((e) => ({
        id: e.id,
        provider: "codex",
        kind: e.kind,
        scope: e.scope ?? "global",
        announcedAt: (snowflakeTime(e.id) ?? opts.now).toISOString(),
        effectiveAt: e.effectiveAt ?? null,
        sourceUrl: `https://x.com/thsottiaux/status/${e.id}`,
        sourceAccount: "@thsottiaux",
        summary: e.summary,
        audience: [],
        verified: false,
      })),
    },
    opts.now,
  );
}

export const down = (source: "codex-reset" | "didreset", now: Date): SourceSnapshot => ({
  source,
  ok: false,
  error: "HTTP 500",
  fetchedAt: now.toISOString(),
  events: [],
});

// ---------- replay: rebuild the adapted tracker snapshots at time `at` ----------

const postTimeOf = (id: string, url?: string | null): number => {
  const m = url ? /status\/(\d+)/.exec(url) : null;
  return (snowflakeTime(m ? m[1] : id) ?? new Date(8.64e15)).getTime();
};

/**
 * Filter the replay fixtures to `at`: drop every post/row
 * published after `at`, drop the live alert, and rebuild last_reset_at from reset
 * rows whose recorded landing time is <= `at`. Labels are the trackers' final ones.
 */
export function replayAt(at: Date): { cr: SourceSnapshot; dr: SourceSnapshot } {
  const t = at.getTime();
  const feed = loadFixture("codex-reset-feed.json");
  const did = loadFixture("didreset-timeline.json");
  // A tracker row exists only once both the post and (for a landing row) the
  // observed landing time are in the past.
  const rowTime = (x: any) =>
    Math.max(postTimeOf(x.id, x.url), x.announced_at ? new Date(x.announced_at).getTime() : 0);
  // The saved Tibo lane holds only the 12 newest posts. Before a reset lands, its
  // announcing post was in that lane, so rebuild it from the reset row's text.
  const lane = new Set(feed.tweets.map((x: any) => x.id));
  const pending = feed.events
    .filter(
      (x: any) => x.group === "reset" && postTimeOf(x.id, x.url) <= t && rowTime(x) > t && !lane.has(x.id),
    )
    .map((x: any) => ({
      id: x.id,
      url: x.url,
      text: x.summary,
      at: new Date(postTimeOf(x.id, x.url)).toISOString(),
      kind: "reset",
      tibo_lane: "reset_related",
      is_reply: false,
    }));
  const f = {
    ...feed,
    signal: null,
    tweets: [...feed.tweets.filter((x: any) => postTimeOf(x.id, x.url) <= t), ...pending],
    radar_context: feed.radar_context.filter((x: any) => postTimeOf(x.id, x.url) <= t),
    events: feed.events.filter((x: any) => rowTime(x) <= t),
  };
  const d = { ...did, events: did.events.filter((e: any) => postTimeOf(e.id, e.sourceUrl) <= t) };
  // Same path as production: feed only, no forecast request.
  return { cr: normalizeCodexReset(f, null, at), dr: normalizeDidResetJson(d, at) };
}
