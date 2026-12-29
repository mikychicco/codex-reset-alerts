// Use tested offset rules for common zones, and the runtime IANA database for other zones.

export const ROME = "Europe/Rome";
export const PACIFIC = "America/Los_Angeles";
export const MIN = 60_000;
export const HOUR = 60 * MIN;

const X_EPOCH_MS = 1288834974657n;

/** Exact post time encoded in an X (Twitter) post id, or null for non-snowflake ids. */
export function snowflakeTime(id: string): Date | null {
  if (!/^\d{15,22}$/.test(id)) return null;
  const ms = (BigInt(id) >> 22n) + X_EPOCH_MS;
  const d = new Date(Number(ms));
  // Sanity window: X snowflakes began in Nov 2010.
  if (d.getUTCFullYear() < 2010 || d.getUTCFullYear() > 2100) return null;
  return d;
}

export interface WallTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// ---- Fast path: the zones this radar uses, by their legal rules ----
// The first Intl time-zone call in a fresh isolate costs ~7 ms of CPU, most of
// the 10 ms the free plan allows a cron run. So the zones we need are computed
// with plain arithmetic; any other zone or year falls back to Intl. A test
// checks this fast path against Intl, hour by hour, 2007-2040.
//   America/Los_Angeles: UTC-8, DST UTC-7 from the 2nd Sunday of March 02:00
//     local (10:00 UTC) to the 1st Sunday of November 02:00 local (09:00 UTC);
//     US rule since 2007.
//   Europe/Rome: UTC+1, DST UTC+2 from the last Sunday of March 01:00 UTC to
//     the last Sunday of October 01:00 UTC; EU rule since 1996.
//   Asia/Shanghai: UTC+8, no DST.

/** UTC ms of the n-th (1-based) Sunday of a month, at hourUtc. */
function nthSunday(year: number, month0: number, n: number, hourUtc: number): number {
  const firstDow = new Date(Date.UTC(year, month0, 1)).getUTCDay();
  const day = 1 + ((7 - firstDow) % 7) + (n - 1) * 7;
  return Date.UTC(year, month0, day, hourUtc);
}
/** UTC ms of the last Sunday of a month, at hourUtc. */
function lastSunday(year: number, month0: number, hourUtc: number): number {
  const last = new Date(Date.UTC(year, month0 + 1, 0));
  return Date.UTC(year, month0, last.getUTCDate() - last.getUTCDay(), hourUtc);
}

/** Offset in minutes from the rules above, or null when Intl must answer. */
export function ruleOffsetMinutes(ms: number, tz: string): number | null {
  if (tz === "UTC" || tz === "Etc/UTC") return 0;
  if (tz === "Asia/Shanghai") return 480;
  const year = new Date(ms).getUTCFullYear();
  if (year < 2007 || year > 2099) return null;
  if (tz === "America/Los_Angeles") {
    return ms >= nthSunday(year, 2, 2, 10) && ms < nthSunday(year, 10, 1, 9) ? -420 : -480;
  }
  if (tz === "Europe/Rome") {
    return ms >= lastSunday(year, 2, 1) && ms < lastSunday(year, 9, 1) ? 120 : 60;
  }
  return null;
}

export function wallTime(d: Date, tz: string): WallTime {
  const off = ruleOffsetMinutes(d.getTime(), tz);
  if (off !== null) {
    const w = new Date(d.getTime() + off * MIN);
    return {
      year: w.getUTCFullYear(),
      month: w.getUTCMonth() + 1,
      day: w.getUTCDate(),
      hour: w.getUTCHours(),
      minute: w.getUTCMinutes(),
      weekday: w.getUTCDay(),
    };
  }
  return intlWallTime(d, tz);
}

/** Wall time through Intl (any zone). Exported for the fast-path test. */
export function intlWallTime(d: Date, tz: string): WallTime {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(d)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAYS.indexOf(parts.weekday),
  };
}

/** Offset of `tz` from UTC at instant `d`, in minutes (Rome winter = +60). */
export function tzOffsetMinutes(d: Date, tz: string): number {
  const w = wallTime(d, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  const truncated = Math.floor(d.getTime() / MIN) * MIN;
  return Math.round((asUtc - truncated) / MIN);
}

/**
 * Instant at which the wall clock in `tz` shows the given date and time.
 * Ambiguous times (clocks going back) resolve to the EARLIER instant, which is
 * the conservative choice for "the reset may land at...". Times that do not
 * exist (clocks going forward) are shifted forward by the length of the gap
 * (02:30 on the spring-forward night becomes 03:30), as most calendars do.
 * Day overflow is allowed (day 32 = next month) for easy "tomorrow" maths.
 */
export function zonedToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const candidates = new Set<number>();
  for (const probe of [guess - 14 * HOUR, guess, guess + 14 * HOUR]) {
    const off = tzOffsetMinutes(new Date(probe), tz);
    candidates.add(guess - off * MIN);
  }
  const target = new Date(guess);
  const valid = [...candidates]
    .filter((t) => {
      const w = wallTime(new Date(t), tz);
      return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) === target.getTime();
    })
    .sort((a, b) => a - b);
  if (valid.length > 0) return new Date(valid[0]);
  // Non-existent local time (spring-forward gap): take the instant just after the gap.
  const after = [...candidates]
    .sort((a, b) => a - b)
    .find((t) => {
      const w = wallTime(new Date(t), tz);
      return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) > target.getTime();
    });
  return new Date(after ?? guess);
}

/** "CET" or "CEST" for Rome at instant d. */
export function romeAbbrev(d: Date): string {
  return tzOffsetMinutes(d, ROME) === 120 ? "CEST" : "CET";
}

const pad = (n: number) => String(n).padStart(2, "0");

export function localHHMM(d: Date, zone: string): string {
  const w = wallTime(d, zone);
  return `${pad(w.hour)}:${pad(w.minute)}`;
}

/** Include the weekday when the date differs in the recipient's time zone. */
export function localLabel(d: Date, now: Date, zone = ROME): string {
  const w = wallTime(d, zone);
  const n = wallTime(now, zone);
  const sameDay = w.year === n.year && w.month === n.month && w.day === n.day;
  const prefix = sameDay ? "" : `${WEEKDAYS[w.weekday]} `;
  return `${prefix}${pad(w.hour)}:${pad(w.minute)} ${zone === ROME ? romeAbbrev(d) : zone}`;
}

/** "YYYY-MM-DD" in the given zone. */
export function dateKey(d: Date, tz: string): string {
  const w = wallTime(d, tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** "4h 32m" / "12m" / "0m". Negative durations render as "0m". */
export function durationLabel(ms: number): string {
  const total = Math.max(0, Math.round(ms / MIN));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Parse "HH:MM" into minutes after midnight. */
export function parseHHMM(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`bad HH:MM value: ${s}`);
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 24 || mi > 59) throw new Error(`bad HH:MM value: ${s}`);
  return h * 60 + mi;
}

/** True when `d` falls inside [start, end) in the configured time zone; handles windows across midnight. */
export function inQuietHours(d: Date, start: string, end: string, zone = ROME): boolean {
  const s = parseHHMM(start);
  const e = parseHHMM(end);
  if (s === e) return false;
  const w = wallTime(d, zone);
  const t = w.hour * 60 + w.minute;
  return s < e ? t >= s && t < e : t >= s || t < e;
}
