// Decides which verdicts become pushes: dedup (72 h), re-alert rules,
// quiet hours (only BURN_NOW_SHORT_FUSE breaks them) and the banked cooldown. Pure: returns decisions + new records.

import type { Verdict } from "./classify";
import { HOUR, MIN, inQuietHours, ROME } from "./time";
import type { Category } from "./types";

export interface AlertRecord {
  key: string;
  category: Category;
  /** "window" / "short" = a burn alert was sent; "info" = banked or conflict only. */
  stage: "window" | "short" | "info";
  resetAt: string | null;
  deadlineAt: string | null;
  firstSentAt: string;
  lastSentAt: string;
  resetChanges: number;
  landedSent: boolean;
  conflictSent: boolean;
  /** Banked event seen during the cooldown: remembered, not pushed. */
  suppressed?: boolean;
}

export type Action =
  | "send_new"
  | "send_reset_changed"
  | "send_4h_mark"
  | "send_landed"
  | "send_conflict"
  | "send_banked"
  | "deferred_quiet_hours"
  | "duplicate"
  | "banked_cooldown"
  | "no_prior_burn"
  | "log_only";

export interface Decision {
  verdict: Verdict;
  action: Action;
  send: boolean;
  updated: boolean;
}

export interface DecideConfig {
  timeZone: string;
  quietStart: string;
  quietEnd: string;
  dedupHours: number;
  resetChangeMin: number;
  bankedCooldownHours: number;
}

export const DEFAULT_DECIDE: DecideConfig = {
  timeZone: ROME,
  quietStart: "00:00",
  quietEnd: "08:00",
  dedupHours: 72,
  resetChangeMin: 5,
  bankedCooldownHours: 12,
};

const isBurnStage = (r?: AlertRecord) => r?.stage === "window" || r?.stage === "short";

function changed(a: string | null, b: string | null, minMin: number): boolean {
  if (!a || !b) return false;
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) > minMin * MIN;
}

export function pruneRecords(
  records: Record<string, AlertRecord>,
  now: Date,
  cfg: DecideConfig,
): Record<string, AlertRecord> {
  const out: Record<string, AlertRecord> = {};
  for (const [k, r] of Object.entries(records)) {
    if (now.getTime() - new Date(r.lastSentAt).getTime() < cfg.dedupHours * HOUR) out[k] = r;
  }
  return out;
}

export function decide(
  verdicts: Verdict[],
  recordsIn: Record<string, AlertRecord>,
  now: Date,
  cfg: DecideConfig = DEFAULT_DECIDE,
): { decisions: Decision[]; records: Record<string, AlertRecord> } {
  const records = { ...pruneRecords(recordsIn, now, cfg) };
  const quiet = inQuietHours(now, cfg.quietStart, cfg.quietEnd, cfg.timeZone);
  const iso = now.toISOString();
  const decisions: Decision[] = [];
  const push = (verdict: Verdict, action: Action, updated = false) =>
    decisions.push({ verdict, action, send: action.startsWith("send_"), updated });

  // Short fuses first so they are never starved by anything else.
  const order: Record<string, number> = {
    BURN_NOW_SHORT_FUSE: 0,
    BURN_WINDOW_OPEN: 1,
    CONFLICT: 2,
    ALREADY_LANDED: 3,
    BANKED_DO_NOT_BURN: 4,
  };
  const sorted = [...verdicts].sort((a, b) => (order[a.category] ?? 9) - (order[b.category] ?? 9));

  for (const v of sorted) {
    const rec = records[v.key];
    // A stale snapshot cannot reopen a reset after we announced its landing.
    if (rec?.landedSent && v.category.startsWith("BURN_")) {
      push(v, "duplicate");
      continue;
    }
    const base = (stage: AlertRecord["stage"]): AlertRecord => ({
      key: v.key,
      category: v.category,
      stage,
      resetAt: v.reset_at,
      deadlineAt: v.deadline_at,
      firstSentAt: rec?.firstSentAt ?? iso,
      lastSentAt: iso,
      resetChanges: rec?.resetChanges ?? 0,
      landedSent: rec?.landedSent ?? false,
      conflictSent: rec?.conflictSent ?? false,
    });

    switch (v.category) {
      case "BURN_WINDOW_OPEN": {
        if (!isBurnStage(rec)) {
          if (quiet) push(v, "deferred_quiet_hours");
          else {
            records[v.key] = base("window");
            push(v, "send_new");
          }
        } else if (changed(rec!.resetAt, v.reset_at, cfg.resetChangeMin) && rec!.resetChanges < 1) {
          if (quiet) push(v, "deferred_quiet_hours");
          else {
            records[v.key] = { ...base(rec!.stage), resetChanges: rec!.resetChanges + 1 };
            push(v, "send_reset_changed", true);
          }
        } else push(v, "duplicate");
        break;
      }
      case "BURN_NOW_SHORT_FUSE": {
        if (!isBurnStage(rec)) {
          records[v.key] = base("short");
          push(v, "send_new");
        } else if (rec!.stage === "window") {
          records[v.key] = { ...base("short"), resetAt: v.reset_at };
          push(v, "send_4h_mark");
        } else if (changed(rec!.resetAt, v.reset_at, cfg.resetChangeMin) && rec!.resetChanges < 1) {
          records[v.key] = { ...base("short"), resetChanges: rec!.resetChanges + 1 };
          push(v, "send_reset_changed", true);
        } else push(v, "duplicate");
        break;
      }
      case "ALREADY_LANDED": {
        if (isBurnStage(rec) && !rec!.landedSent && quiet) push(v, "deferred_quiet_hours");
        else if (isBurnStage(rec) && !rec!.landedSent) {
          records[v.key] = { ...rec!, landedSent: true, lastSentAt: iso, category: v.category };
          push(v, "send_landed");
        } else push(v, isBurnStage(rec) ? "duplicate" : "no_prior_burn");
        break;
      }
      case "CONFLICT": {
        if (!rec?.conflictSent && quiet) push(v, "deferred_quiet_hours");
        else if (!rec?.conflictSent) {
          records[v.key] = {
            ...(rec ?? base("info")),
            conflictSent: true,
            lastSentAt: iso,
            category: rec?.category ?? v.category,
          };
          push(v, "send_conflict");
        } else push(v, "duplicate");
        break;
      }
      case "BANKED_DO_NOT_BURN": {
        if (rec) {
          push(v, "duplicate");
          break;
        }
        if (quiet) {
          push(v, "deferred_quiet_hours");
          break;
        }
        const recentBanked = Object.values(records).some(
          (r) =>
            r.category === "BANKED_DO_NOT_BURN" &&
            r.key !== v.key &&
            !r.suppressed &&
            now.getTime() - new Date(r.lastSentAt).getTime() < cfg.bankedCooldownHours * HOUR,
        );
        records[v.key] = recentBanked ? { ...base("info"), suppressed: true } : base("info");
        push(v, recentBanked ? "banked_cooldown" : "send_banked");
        break;
      }
      default:
        push(v, "log_only");
    }
  }
  return { decisions, records };
}
