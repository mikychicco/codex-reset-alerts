// One radar cycle: fetch both sources, track their health, classify, decide,
// push, log, heartbeat, persist. Dependencies are injected so tests can run it.

import { classify, didresetLagging, type Verdict } from "./classify";
import { buildConfig, type Env, type Overrides, type RadarConfig } from "./config";
import { decide, type Decision } from "./decide";
import { fetchCodexReset, fetchDidReset } from "./fetchers";
import { formatAlert, formatSimple, type PushMessage } from "./format";
import { deliveryStatus, type Sender } from "./ntfy";
import {
  appendLog,
  CONFIG_KEY,
  loadState,
  saveState,
  shouldWrite,
  type RadarState,
  type WriteNeed,
} from "./state";
import { dateKey, HOUR, parseHHMM, localHHMM, localLabel, wallTime } from "./time";
import type { SourceName, SourceSnapshot } from "./types";

export interface PollDeps {
  env: Env;
  now: Date;
  sender: Sender;
  fetcher?: typeof fetch;
  /** Minimum interval between writes to the same key. In-memory replays do not need a delay. */
  minWriteIntervalMs?: number;
  /** Replace both fetchers (tests, replay). */
  snapshots?: SourceSnapshot[];
}

export interface PollResult {
  paused: boolean;
  sources: Array<{ source: SourceName; ok: boolean; via?: string; error?: string; events: number }>;
  verdicts: Verdict[];
  decisions: Array<{ key: string; category: string; action: string; sent: boolean }>;
  pushes: Array<{ title: string; priority: number; ok: boolean }>;
  wrote: boolean;
  state: RadarState;
}

const MAX_PUSHES_PER_POLL = 5;

type HealthNotice =
  | { kind: "warning" | "recovery"; source: SourceName; message: PushMessage; note?: string }
  | { kind: "heartbeat"; message: PushMessage };

/**
 * Alerts sent by this isolate (key -> category|reset_at). If the KV write after a
 * push fails, this stops the same alert from going out again on the next minute
 * while the isolate lives. KV remains the real dedup store.
 */
const sentInIsolate = new Map<string, string>();
/** Polls run by this isolate; 1 = a cold start (logged to explain CPU time). */
let isolateRuns = 0;
export const _resetIsolateMemory = () => sentInIsolate.clear();
const order: WriteNeed[] = ["none", "soft", "hard", "critical"];
const maxNeed = (a: WriteNeed, b: WriteNeed): WriteNeed => (order.indexOf(a) >= order.indexOf(b) ? a : b);

function actionClass(d: Decision): string {
  if (d.send || d.action === "duplicate") return "alerted";
  return d.action;
}

export class SettingsUnavailable extends Error {}

export async function loadOverrides(kv: KVNamespace): Promise<Overrides> {
  try {
    return (await kv.get<Overrides>(CONFIG_KEY, "json")) ?? {};
  } catch {
    // Only a missing entry permits defaults. A failed read could hide a pause or quiet hours.
    throw new SettingsUnavailable("settings unavailable");
  }
}

export async function runPoll(deps: PollDeps): Promise<PollResult> {
  const { env, now, sender } = deps;
  const kv = env.RADAR_KV;
  const state = await loadState(kv, now);
  const cfg: RadarConfig = buildConfig(env, await loadOverrides(kv));
  let need: WriteNeed = "soft";
  const zone = cfg.decide.timeZone;
  const pushes: PollResult["pushes"] = [];
  const send = async (msg: PushMessage) => {
    let r: Awaited<ReturnType<Sender>>;
    try {
      r = await sender(msg);
    } catch {
      // One rejected delivery must not strand the rest of the reserved batch.
      r = { ok: false, status: 0, error: "sender threw" };
    }
    pushes.push({ title: msg.title, priority: msg.priority, ok: r.ok });
    if (!r.ok) console.warn(JSON.stringify({ msg: "push failed", status: deliveryStatus(r.status) }));
    return r;
  };

  if (state.heartbeatDate === null) state.heartbeatDate = dateKey(now, zone); // no heartbeat on day one
  const persist = async () => {
    // saveState increments these fields before the KV put. Count only successful writes.
    const counts = { ...state.kv };
    const lastPersistAt = state.lastPersistAt;
    try {
      await saveState(kv, state, now);
      return true;
    } catch {
      state.kv = counts;
      state.lastPersistAt = lastPersistAt;
      console.log(JSON.stringify({ msg: "state write failed" }));
      return false;
    }
  };
  state.lastPollAt = now.toISOString();
  state.polls += 1;

  if (cfg.paused) {
    const wrote = shouldWrite(state, "soft", now) && (await persist());
    console.log(JSON.stringify({ msg: "paused" }));
    return { paused: true, sources: [], verdicts: [], decisions: [], pushes, wrote, state };
  }

  // ---- fetch ----
  const ua = cfg.userAgent;
  const fetcher = deps.fetcher ?? fetch;
  const backoff = (s: SourceName) => {
    const ra = state.health[s].retryAfter;
    return ra && new Date(ra) > now;
  };
  const snapshots: SourceSnapshot[] =
    deps.snapshots ??
    (await Promise.all([
      backoff("codex-reset")
        ? Promise.resolve<SourceSnapshot>({
            source: "codex-reset",
            ok: false,
            error: "backoff",
            fetchedAt: now.toISOString(),
            events: [],
          })
        : fetchCodexReset(ua, now, fetcher),
      backoff("didreset")
        ? Promise.resolve<SourceSnapshot>({
            source: "didreset",
            ok: false,
            error: "backoff",
            fetchedAt: now.toISOString(),
            events: [],
          })
        : fetchDidReset(ua, now, fetcher),
    ]));

  // ---- source health ----
  const notices: HealthNotice[] = [];
  for (const snap of snapshots) {
    const h = state.health[snap.source];
    if (snap.error === "backoff") continue;
    if (snap.ok) {
      // A zero streak with warned=true means a recovery notice is still pending.
      // Report current health immediately, even when the delivery needs another poll.
      if (h.warned) {
        const note = h.streak ? `after ${h.streak} failed polls` : undefined;
        const back = note ? `Back ${note}.` : "Back online.";
        const detail = snapshots.every((s) => s.ok) ? `${back} Alerts use both sources again.` : back;
        notices.push({
          kind: "recovery",
          source: snap.source,
          message: formatSimple(`Radar: ${snap.source} recovered`, [detail], 2, ["white_check_mark"]),
          note,
        });
      }
      if (h.streak > 0) {
        need = maxNeed(need, "critical");
        h.streak = 0;
      }
      if (h.via !== (snap.via ?? null)) {
        if (h.via !== null)
          appendLog(state, {
            at: now.toISOString(),
            key: `source:${snap.source}`,
            category: "SOURCE",
            action: `via ${snap.via}`,
            note: snap.error,
          });
        h.via = snap.via ?? null;
        need = maxNeed(need, "hard");
      }
      h.lastOkAt = now.toISOString();
      h.lastError = snap.error ?? null;
      if (h.retryAfter) {
        h.retryAfter = null;
        need = maxNeed(need, "hard");
      }
    } else {
      h.streak += 1;
      h.lastError = snap.error ?? "unknown error";
      if (snap.retryAfter) {
        h.retryAfter = snap.retryAfter;
        need = maxNeed(need, "critical");
      }
      // Health counts must survive even near the KV write cap, or the warning never fires.
      if (h.streak <= cfg.failWarnPolls) need = maxNeed(need, "critical");
      if (h.streak >= cfg.failWarnPolls && !h.warned) {
        notices.push({
          kind: "warning",
          source: snap.source,
          message: formatSimple(
            `Radar warning: ${snap.source} failing`,
            [
              `${h.streak} failed polls in a row (${h.lastError}). Burn alerts now rely on the other source only.`,
            ],
            3,
            ["warning"],
          ),
          note: h.lastError,
        });
      }
    }
  }

  // ---- classify + decide ----
  const verdicts = classify(snapshots, now, cfg.classify);
  const lag = didresetLagging(snapshots, cfg.classify);
  if (lag !== state.didresetLagging) {
    state.didresetLagging = lag;
    appendLog(state, {
      at: now.toISOString(),
      key: "source:didreset",
      category: "SOURCE",
      action: lag ? "lagging" : "caught_up",
    });
    need = maxNeed(need, "hard");
  }
  const before = JSON.stringify(state.records);
  const { decisions, records } = decide(verdicts, state.records, now, cfg.decide);

  // ---- heartbeat ----
  const localDay = dateKey(now, zone);
  const w = wallTime(now, zone);
  if (state.heartbeatDate !== localDay && w.hour * 60 + w.minute >= parseHHMM(cfg.heartbeatAt)) {
    const bad = (Object.keys(state.health) as SourceName[]).filter((s) => state.health[s].streak > 0);
    const active = verdicts.find((v) => v.category.startsWith("BURN_"));
    notices.push({
      kind: "heartbeat",
      message: formatSimple(
        `${bad.length ? "Radar DEGRADED" : "Radar OK"}, last poll ${localHHMM(now, zone)}`,
        [
          `codex-reset ${state.health["codex-reset"].streak ? "failing" : "ok"} · didreset ${state.health.didreset.streak ? "failing" : "ok"}${state.health.didreset.via === "csv-fallback" ? " (csv)" : ""}${lag ? " (lagging)" : ""} · ${active ? `active: ${active.category} ${active.reset_at ? localLabel(new Date(active.reset_at), now, zone) : ""}` : "no reset announced"}`,
        ],
        1,
        ["satellite"],
      ),
    });
  }

  state.active = verdicts
    .filter((v) => v.category !== "IGNORE")
    .slice(0, 10)
    .map((v) => ({
      key: v.key,
      category: v.category,
      reset_at: v.reset_at,
      deadline_at: v.deadline_at,
      confidence: v.confidence,
    }));

  // Select before reserving. decide orders urgent resets first. A capped alert
  // must be eligible again even if this reservation is the day's last write.
  const oldRecords = state.records;
  const undoAlert = (d: Decision, reason: string) => {
    const key = d.verdict.key;
    if (oldRecords[key]) records[key] = oldRecords[key];
    else delete records[key];
    d.action = `${d.action}_${reason}` as Decision["action"];
    d.send = false;
  };
  const alerts: Array<{ decision: Decision; sig: string }> = [];
  for (const d of decisions) {
    if (!d.send) continue;
    const sig = `${d.verdict.category}|${d.verdict.reset_at ?? ""}|${d.action}`;
    if (sentInIsolate.get(d.verdict.key) === sig) {
      d.action = `${d.action}_already_sent` as Decision["action"];
      d.send = false;
    } else if (alerts.length >= MAX_PUSHES_PER_POLL) {
      undoAlert(d, "deferred_cap");
    } else {
      alerts.push({ decision: d, sig });
    }
  }
  state.records = records;
  const selected = notices.slice(0, MAX_PUSHES_PER_POLL - alerts.length);
  const previousDay = state.heartbeatDate;
  const markNotice = (notice: HealthNotice, reserved: boolean) => {
    if (notice.kind === "heartbeat") state.heartbeatDate = reserved ? localDay : previousDay;
    else state.health[notice.source].warned = notice.kind === "warning" ? reserved : !reserved;
  };

  // One KV write reserves the selected batch before the first delivery attempt.
  const hasBatch = alerts.length + selected.length > 0;
  for (const notice of selected) markNotice(notice, true);
  const reserved = hasBatch && shouldWrite(state, "critical", now) && (await persist());
  const nextWriteAt = reserved ? Date.now() + (deps.minWriteIntervalMs ?? 0) : 0;
  if (reserved) need = "critical";
  for (const { decision: d, sig } of alerts) {
    if (!reserved) {
      undoAlert(d, "not_reserved");
      continue;
    }
    const r = await send(formatAlert(d.verdict, now, { updated: d.updated, timeZone: zone }));
    if (r.ok) sentInIsolate.set(d.verdict.key, sig);
    else undoAlert(d, "failed");
  }
  for (const notice of selected) {
    if (!reserved) {
      markNotice(notice, false);
      continue;
    }
    const r = await send(notice.message);
    if (!r.ok) markNotice(notice, false);
    if (notice.kind === "heartbeat") {
      appendLog(state, {
        at: now.toISOString(),
        key: "heartbeat",
        category: "HEARTBEAT",
        action: r.ok ? "sent" : "failed",
      });
    } else {
      const action =
        notice.kind === "warning"
          ? r.ok
            ? "warned"
            : "warn_failed"
          : r.ok
            ? "recovered"
            : "recovered_push_failed";
      appendLog(state, {
        at: now.toISOString(),
        key: `source:${notice.source}`,
        category: "SOURCE",
        action,
        note: notice.note,
      });
    }
  }
  if (JSON.stringify(records) !== before) need = maxNeed(need, "critical");

  // ---- classification log (only changes) ----
  const seen = new Set<string>();
  for (const d of decisions) {
    const v = d.verdict;
    seen.add(v.key);
    const sig = `${v.category}|${v.reset_at ?? ""}|${v.confidence}|${actionClass(d)}`;
    const prev = state.lastLogged[v.key];
    if (prev?.sig === sig && !d.send) continue;
    state.lastLogged[v.key] = { sig, at: now.toISOString() };
    appendLog(state, {
      at: now.toISOString(),
      key: v.key,
      category: v.category,
      action: d.action,
      reset_at: v.reset_at,
      deadline_at: v.deadline_at,
      confidence: v.confidence,
      stances: `cr=${v.stances["codex-reset"]} dr=${v.stances.didreset}`,
      postId: v.postId,
      note: v.reasons.join("; ").slice(0, 240),
    });
    need = maxNeed(need, "hard");
  }
  for (const [k, e] of Object.entries(state.lastLogged)) {
    if (!seen.has(k) && now.getTime() - new Date(e.at).getTime() > 72 * HOUR) delete state.lastLogged[k];
  }

  // If a delivery failed, retry is possible only when this write saves its rollback.
  // Never consume an extra write trying to persist a batch that was not reserved.
  let wrote = false;
  if ((!hasBatch || reserved) && shouldWrite(state, need, now)) {
    // The reservation and the delivery result share a key. Count network time
    // towards the interval so a fast failure won't lose its retry to a KV 429.
    const wait = nextWriteAt - Date.now();
    if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
    wrote = await persist();
  }

  const result: PollResult = {
    paused: false,
    sources: snapshots.map((s) => ({
      source: s.source,
      ok: s.ok,
      via: s.via,
      error: s.error,
      events: s.events.length,
    })),
    verdicts,
    decisions: decisions.map((d) => ({
      key: d.verdict.key,
      category: d.verdict.category,
      action: d.action,
      sent: d.send,
    })),
    pushes,
    wrote,
    state,
  };
  console.log(
    JSON.stringify({
      msg: "poll",
      isolateRun: ++isolateRuns,
      sources: result.sources,
      verdicts: decisions
        .filter((d) => d.verdict.category !== "IGNORE")
        .map((d) => `${d.verdict.key}=${d.verdict.category}/${d.action}`),
      pushes: pushes.map((p) => `${p.priority}:${p.ok ? "ok" : "FAIL"}`),
      wrote,
    }),
  );
  return result;
}
