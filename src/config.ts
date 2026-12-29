import { DEFAULT_CLASSIFY, type ClassifyConfig } from "./classify";
import { DEFAULT_DECIDE, type DecideConfig } from "./decide";
import { parseHHMM } from "./time";

export interface Env {
  RADAR_KV: KVNamespace;
  // Secrets (wrangler secret put ...)
  NTFY_TOPIC?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  STATUS_TOKEN?: string;
  ADMIN_TOKEN?: string;
  // Plain vars (wrangler.toml [vars])
  NTFY_SERVER?: string;
  TIME_ZONE?: string;
  QUIET_START?: string;
  QUIET_END?: string;
  HEARTBEAT_AT?: string;
  PAUSED?: string;
  SHORT_FUSE_HOURS?: string;
  VAGUE_LEAD_HOURS?: string;
  USER_AGENT?: string;
  POLL_INTERVAL_MIN?: string;
}

/** Optional live overrides stored in KV key "config" (no redeploy needed). */
export interface Overrides {
  paused?: boolean;
  quietStart?: string;
  quietEnd?: string;
  heartbeatAt?: string;
}

export interface RadarConfig {
  paused: boolean;
  ntfyServer: string;
  userAgent: string;
  heartbeatAt: string;
  pollIntervalMin: number;
  failWarnPolls: number;
  classify: ClassifyConfig;
  decide: DecideConfig;
}

export const DEFAULT_USER_AGENT =
  "codex-reset-alerts/1.0 (+https://github.com/mikychicco/codex-reset-alerts)";

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : d;
};

const hhmm = (v: string | undefined, d: string) => {
  if (!v) return d;
  try {
    parseHHMM(v);
    return v;
  } catch {
    return d;
  }
};

export function buildConfig(env: Env, o: Overrides = {}): RadarConfig {
  const shortFuseHours = num(env.SHORT_FUSE_HOURS, DEFAULT_CLASSIFY.shortFuseHours);
  return {
    paused: o.paused ?? env.PAUSED === "true",
    ntfyServer: env.NTFY_SERVER || "https://ntfy.sh",
    userAgent: env.USER_AGENT || DEFAULT_USER_AGENT,
    heartbeatAt: hhmm(o.heartbeatAt ?? env.HEARTBEAT_AT, "09:00"),
    pollIntervalMin: num(env.POLL_INTERVAL_MIN, 1),
    failWarnPolls: 10,
    classify: {
      ...DEFAULT_CLASSIFY,
      shortFuseHours,
      timing: {
        ...DEFAULT_CLASSIFY.timing,
        vagueLeadHours: num(env.VAGUE_LEAD_HOURS, DEFAULT_CLASSIFY.timing.vagueLeadHours),
      },
    },
    decide: {
      ...DEFAULT_DECIDE,
      timeZone: env.TIME_ZONE || DEFAULT_DECIDE.timeZone,
      quietStart: hhmm(o.quietStart ?? env.QUIET_START, DEFAULT_DECIDE.quietStart),
      quietEnd: hhmm(o.quietEnd ?? env.QUIET_END, DEFAULT_DECIDE.quietEnd),
    },
  };
}
