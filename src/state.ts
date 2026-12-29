// Everything the radar remembers lives in ONE KV key ("state"), written only when
// something changed. The KV free tier allows 1,000 writes/day and a 1-minute cron
// runs 1,440 times/day, so writing every poll is not an option. See README.

import type { AlertRecord } from "./decide";
import type { Category, SourceName } from "./types";

export const STATE_KEY = "state";
export const CONFIG_KEY = "config";
export const LOG_MAX = 200;
/** Minutes between "soft" writes (last poll time, last OK times). */
export const SOFT_WRITE_EVERY_MIN = 10;
/** Above this many writes today, only alert-critical writes happen. */
export const WRITE_BUDGET_SOFT = 700;
export const WRITE_BUDGET_HARD = 950;

export interface SourceHealth {
  streak: number;
  lastOkAt: string | null;
  lastError: string | null;
  warned: boolean;
  via: string | null;
  retryAfter: string | null;
}

export interface LogEntry {
  at: string;
  key: string;
  category: Category | "SOURCE" | "HEARTBEAT" | "TEST";
  action: string;
  reset_at?: string | null;
  deadline_at?: string | null;
  confidence?: string;
  stances?: string;
  postId?: string | null;
  note?: string;
}

export interface RadarState {
  v: 1;
  createdAt: string;
  lastPollAt: string | null;
  lastPersistAt: string | null;
  heartbeatDate: string | null;
  health: Record<SourceName, SourceHealth>;
  records: Record<string, AlertRecord>;
  /** key -> { sig, at }: last logged signature, so unchanged verdicts are not re-logged. */
  lastLogged: Record<string, { sig: string; at: string }>;
  log: LogEntry[];
  kv: { day: string; writes: number };
  /** Short summary of the newest non-noise verdicts, for /status. */
  active: Array<{
    key: string;
    category: string;
    reset_at: string | null;
    deadline_at: string | null;
    confidence: string;
  }>;
  didresetLagging: boolean;
  polls: number;
}

const emptyHealth = (): SourceHealth => ({
  streak: 0,
  lastOkAt: null,
  lastError: null,
  warned: false,
  via: null,
  retryAfter: null,
});

export function freshState(now: Date): RadarState {
  return {
    v: 1,
    createdAt: now.toISOString(),
    lastPollAt: null,
    lastPersistAt: null,
    heartbeatDate: null,
    health: { "codex-reset": emptyHealth(), didreset: emptyHealth() },
    records: {},
    lastLogged: {},
    log: [],
    kv: { day: now.toISOString().slice(0, 10), writes: 0 },
    active: [],
    didresetLagging: false,
    polls: 0,
  };
}

export async function loadState(kv: KVNamespace, now: Date): Promise<RadarState> {
  const raw = await kv.get<RadarState>(STATE_KEY, "json");
  if (!raw || raw.v !== 1) return freshState(now);
  const base = freshState(now);
  return { ...base, ...raw, health: { ...base.health, ...raw.health } };
}

export function appendLog(state: RadarState, entry: LogEntry): void {
  state.log.push(entry);
  if (state.log.length > LOG_MAX) state.log.splice(0, state.log.length - LOG_MAX);
}

export type WriteNeed = "none" | "soft" | "hard" | "critical";

/** Decide whether to write now, given what changed and today's write budget. */
export function shouldWrite(state: RadarState, need: WriteNeed, now: Date): boolean {
  const today = now.toISOString().slice(0, 10);
  const writes = state.kv.day === today ? state.kv.writes : 0;
  if (need === "none") return false;
  if (writes >= WRITE_BUDGET_HARD) return need === "critical" && writes < 995;
  if (writes >= WRITE_BUDGET_SOFT) return need === "critical";
  if (need === "soft") {
    const last = state.lastPersistAt ? new Date(state.lastPersistAt).getTime() : 0;
    return now.getTime() - last >= SOFT_WRITE_EVERY_MIN * 60_000;
  }
  return true;
}

export async function saveState(kv: KVNamespace, state: RadarState, now: Date): Promise<void> {
  const today = now.toISOString().slice(0, 10);
  if (state.kv.day !== today) state.kv = { day: today, writes: 0 };
  state.kv.writes += 1;
  state.lastPersistAt = now.toISOString();
  await kv.put(STATE_KEY, JSON.stringify(state));
}
