// Reads the wording of a reset post and extracts what matters for the radar:
// is a regular (automatic) reset coming, by when, how precise is the time,
// is it banked, is it a completion post, a tease or an outage note.
// Pure functions: no I/O, fully unit-tested.

import { HOUR, MIN, PACIFIC, ROME, wallTime, zonedToUtc } from "./time";

export type Precision = "exact" | "around" | "by" | "within" | "eod" | "day";

export interface TimingConfig {
  /** "by 4pm": the reset may land this many hours before the deadline. */
  vagueLeadHours: number;
  /** "at 10am": earliest plausible = 10am minus this many minutes. */
  exactBufferMin: number;
  /** "around 4pm": earliest plausible = 4pm minus this many minutes. */
  aroundBufferMin: number;
  /** "by EOD" / "tomorrow" with no clock: earliest = this hour (Pacific) that day. */
  dayStartHourPacific: number;
}

export const DEFAULT_TIMING: TimingConfig = {
  vagueLeadHours: 4,
  exactBufferMin: 0,
  aroundBufferMin: 60,
  dayStartHourPacific: 8,
};

export interface FutureTime {
  /** Latest promised time (the "by" / "at" time). */
  deadline: Date;
  /** Earliest plausible landing: what "time left" is measured against. */
  earliest: Date;
  precision: Precision;
  /** True when the post names a clock time or a duration (not just "today"/"EOD"). */
  hasClock: boolean;
  tz: string;
  tzAssumed: boolean;
  /** Short human note, e.g. 'said "by 4pm PST"'. */
  phrase: string;
}

export interface TextAnalysis {
  /** Text names a regular reset (the word "reset" not preceded by "banked"). */
  regularReset: boolean;
  banked: boolean;
  /** Text says it is for everyone / all paid plans / global. */
  globalWords: boolean;
  /** Text limits it to one plan, e.g. "only for Business". */
  planOnly: string | null;
  /** A denial with no later, independently timed reset in this text. */
  denied: boolean;
  future: FutureTime | null;
  completion: boolean;
  tease: boolean;
  /** Hedged wording ("maybe", "might", "how about"): never a burn alert. */
  hedged: boolean;
  outage: boolean;
}

const TZ_PATTERN =
  "(pst|pdt|pt|pacific(?: time)?|utc\\s*\\+\\s*0?8(?::00)?|utc|gmt|et|est|edt|eastern|cest|cet|bjt|beijing(?: time)?)";

const TZ_MAP: Array<[RegExp, string]> = [
  [/^(pst|pdt|pt|pacific)/, PACIFIC],
  [/^(utc\s*\+\s*0?8|bjt|beijing)/, "Asia/Shanghai"],
  [/^(utc|gmt)/, "UTC"],
  [/^(et|est|edt|eastern)/, "America/New_York"],
  [/^(cet|cest)/, ROME],
];

function tzFromToken(tok: string | undefined): string | null {
  if (!tok) return null;
  const t = tok.toLowerCase().trim();
  for (const [re, tz] of TZ_MAP) if (re.test(t)) return tz;
  return null;
}

// Third-person wording that only appears in a tracker's own summary of a past
// event ("Tibo posted…", "the reset promised for 6pm PT landed at…"), never in a
// live announcement. Such sentences can never open a burn window.
const HARD_PAST =
  /\b(promised|on our checks|arrived at|landed at|retires once|confirmed that|confirmed it|announced|operator|on stage|tibo|the previous day|that afternoon|that evening)\b/;
const PAST =
  /\b(landed|done|propagated|propagate|arrived|completed|got through|went through|was|were|has been|have been|back to 100|all set|is live|is online|pressed|processed)\b/;
const STRONG_FUTURE =
  /\b(will|we'll|we will|tomorrow|tonight|landing|lands|coming|going to|gonna|next one|another one|again|later today)\b/;
const COMPLETION =
  /\b(done|landed|propagated|completed?|back to 100|all set|went through|got through|has been reset|have been reset|been processed|is live|is online|pressed)\b/;
const BANKED = /\bbanked\b/;
const GLOBAL_WORDS =
  /\b(global(ly)?|everyone|everyone's|everybody|for all|all (paid )?(users|accounts|plans|subscribers|subscriptions|tiers)|all paid|every (paid )?(user|account|plan|subscription)|across the board|automatic(ally)?)\b/;
const PLAN_ONLY =
  /\b(?:only (?:for )?(?:chatgpt )?(plus|pro|business|team|enterprise|edu)|(plus|pro|business|team|enterprise|edu) (?:users |accounts |plans? |subscribers |teams )?only)\b/;
const PLAN_AUDIENCE =
  /\b(?:for|to) (?:all )?(?:the )?(?:chatgpt )?(plus|pro|business|team|enterprise|edu)\b(?: (?:teams|users|accounts|workspaces|subscribers|subscriptions|plans?)\b|(?= (?:at|by|on|today|tomorrow|tonight)\b|[.!?]|$))/;
const PLAN_SUBJECT =
  /^(?:all )?(?:chatgpt )?(plus|pro|business|team|enterprise|edu) (?:users|accounts|teams|subscribers) (?:will )?(?:get|receive) (?:a |the )?(?:full |usage )?reset\b/;
const MORE_PLANS =
  /^\s*(?:,|and\b|or\b|&|\/|\+)\s*(?:and )?(?:for )?(?:chatgpt )?(?:plus|pro|business|team|enterprise|edu)\b/;
// Match a negated reset, never a bare "no" or "not" ("no later than", "not only").
const DENIAL =
  /\b(?:(?:no|not (?:doing )?a|isn't a|(?:won't|can't|not) be (?:a|another)) (?:(?:more|codex|chatgpt|global|automatic|regular|full|usage|rate|limits?) ){0,5}resets?|(?:won't|can't|not|never|no plans to) (?:be |going to )?(?:reset(?:s|ting)?|land(?:ing)?))\b/;
// Permit a short time phrase between the reset and its cancellation, never arbitrary prose.
const CANCELLED =
  /\bresets? (?:scheduled for )?(?:(?:today|tomorrow|tonight|at|by|around|before|[ap]m|p[sd]?t|utc|\d{1,2}(?::\d{2})?(?:[ap]m)?) ){0,6}(?:(?:is |has been |was )?cancell?ed|(?:will not|won't|isn't|is not|not) (?:be )?(?:happen(?:ing)?|come|coming|arrive|at|by|today|tomorrow|tonight))\b/;
const CORRECTION = /\b(reset(?:s|ting)?|another one|next one|it will land)\b/;
const TEASE =
  /\b(maybe|might|perhaps|possibly|soon|stay tuned|wonder|how about|what if|more resets coming|next week|hint)\b|👀/;
const HEDGE =
  /\b(maybe|might|perhaps|possibly|wonder|how about|what if|could be|thinking about|considering|not sure|hopefully|hoping|aiming|trying to|tbd|if all goes well|(?:may|could) (?:not )?(?:land|reset|happen|come|arrive|slip|drop|go out|be))\b/;
/** A follow-up sentence that only gives the timing of the reset just named. */
const CONTINUATION =
  /^(lands?|landing|by|before|around|at|eta|expect|should|will|it will|it'll|propagat\w*|arriv\w*|rolling|timing)\b/;
/** A sentence that actually talks about a reset landing (not "enjoy today"). */
const ANCHOR = /\b(reset|resets|resetting|lands?|landing|another one|next one|limits)\b/;
const OUTAGE =
  /\b(outage|degraded|incident|investigating|downtime|elevated errors?|is down|are down|status page|disruption)\b/;

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function normalize(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase();
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+|\n+|;\s+/)
    .map((s) => s.trim().replace(/[ \t]+/g, " "))
    .filter(Boolean);
}

function restrictedPlan(sentences: string[]): string | null {
  for (const [i, sentence] of sentences.entries()) {
    // "For all Pro users" still names one audience. "Not only for Pro users" does not.
    const s = sentence.replace(/\bnot (?:only|just) (?:for )?/g, "");
    const subject = PLAN_SUBJECT.exec(s);
    if (subject) return subject[1];
    const only = PLAN_ONLY.exec(s);
    const audience = PLAN_AUDIENCE.exec(s);
    const match = only ?? audience;
    if (!match) continue;
    const tail = s.slice(match.index + match[0].length);
    if (!ANCHOR.test(s)) {
      // Only a short qualifier can attach to a nearby reset. "For Pro users,
      // office hours..." has its own subject and says nothing about the reset.
      if (!/^(?:it's |it is |this is )?$/.test(s.slice(0, match.index))) continue;
      if (!/^(?: (?:users|subscribers|accounts|teams))?[.!?…]?$/.test(tail)) continue;
      if (
        sentences.length > 1 &&
        !ANCHOR.test(sentences[i - 1] ?? "") &&
        !ANCHOR.test(sentences[i + 1] ?? "")
      )
        continue;
    }
    if (only) return only[1] ?? only[2];
    if (!MORE_PLANS.test(tail)) return match[1];
  }
  return null;
}

// Keep a later correction separate so it cannot inherit the denied day or clock.
function afterDenial(sentences: string[]): string[] | null {
  const denied = (s: string) => DENIAL.test(s) || CANCELLED.test(s);
  if (!sentences.some(denied)) return null;
  const clauses = sentences.flatMap((s) => s.split(/\s+(?:but|however|instead)\b,?\s+/));
  for (let i = clauses.length - 1; i >= 0; i--) {
    if (denied(clauses[i])) return clauses.slice(i + 1);
  }
  return null;
}

function isFutureEligible(s: string): boolean {
  if (HARD_PAST.test(s)) return false;
  if (PAST.test(s) && !STRONG_FUTURE.test(s)) return false;
  return true;
}

interface Clock {
  hour: number; // 0-24
  minute: number;
  tz: string | null;
  qualifier: "exact" | "around" | "by";
  raw: string;
}

function qualifierBefore(prefix: string): "exact" | "around" | "by" {
  const p = prefix.slice(-28);
  if (/(by|before|until|till|no later than|latest)\s*$/.test(p)) return "by";
  if (/(around|about|approximately|approx\.?|roughly|~)\s*$/.test(p)) return "around";
  return "exact";
}

function findClock(s: string): Clock | null {
  // Words first: noon / midnight.
  const word = new RegExp(`\\b(noon|midday|midnight)\\b\\s*${TZ_PATTERN}?`).exec(s);
  const re = new RegExp(
    `(?<![\\d.:])(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a\\.m\\.|p\\.m\\.)?\\s*${TZ_PATTERN}?(?![\\w])`,
    "g",
  );
  let best: Clock | null = null;
  let bestIdx = Infinity;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const [raw, hStr, minStr, ampm, tzTok] = m;
    if (!ampm && !tzTok) continue; // "6.3", "Day 13", "2/2" are not times
    if (!ampm && !minStr && !/^(utc|gmt)/.test(tzTok ?? "")) {
      // "10 PST" without am/pm or minutes is unusual; accept only 24h style with UTC/GMT
      // or when hour > 12 (unambiguous 24h clock).
      if (Number(hStr) <= 12) continue;
    }
    let hour = Number(hStr);
    const minute = minStr ? Number(minStr) : 0;
    if (minute > 59) continue;
    if (ampm) {
      if (hour < 1 || hour > 12) continue;
      const pm = ampm.startsWith("p");
      if (pm && hour !== 12) hour += 12;
      if (!pm && hour === 12) hour = 0;
    } else if (hour > 24) continue;
    if (m.index < bestIdx) {
      bestIdx = m.index;
      let qualifier = qualifierBefore(s.slice(0, m.index));
      if (/^\s*-?ish\b/.test(s.slice(m.index + raw.length))) qualifier = "around";
      best = { hour, minute, tz: tzFromToken(tzTok), qualifier, raw: raw.trim() };
    }
  }
  if (word && word.index < bestIdx) {
    const isMidnight = word[1] === "midnight";
    best = {
      hour: isMidnight ? 24 : 12,
      minute: 0,
      tz: tzFromToken(word[2]),
      qualifier: isMidnight ? "by" : qualifierBefore(s.slice(0, word.index)),
      raw: word[0].trim(),
    };
  }
  return best;
}

interface DayRef {
  kind: "offset" | "weekday" | "tonight";
  offset?: number;
  weekday?: number;
  raw: string;
}

function findDayRef(s: string): DayRef | null {
  let m = /\bday after tomorrow\b/.exec(s);
  if (m) return { kind: "offset", offset: 2, raw: m[0] };
  m = /\b(tomorrow|tmrw|tmr|tomorow)\b/.exec(s);
  if (m) return { kind: "offset", offset: 1, raw: m[0] };
  m = /\btonight\b/.exec(s);
  if (m) return { kind: "tonight", raw: m[0] };
  m = /\b(today|this (?:morning|afternoon|evening))\b/.exec(s);
  if (m) return { kind: "offset", offset: 0, raw: m[0] };
  m = /\b(?:on |this |for |by |until )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.exec(s);
  if (m) return { kind: "weekday", weekday: WEEKDAY_NAMES.indexOf(m[1]), raw: m[0].trim() };
  return null;
}

function findDuration(s: string): { ms: number; raw: string } | null {
  const numWord = (w: string | undefined): number => {
    if (!w || w === "a" || w === "an" || w === "one") return 1;
    if (/couple/.test(w)) return 2;
    if (/few/.test(w)) return 3;
    const n = Number(w);
    return Number.isFinite(n) && n > 0 ? n : 1;
  };
  let m = /\bwithin the (?:next )?hour\b/.exec(s);
  if (m) return { ms: HOUR, raw: m[0] };
  m =
    /\b(?:within|in) (?:the )?(?:next )?(an?|one|\d+|a few|few|a couple of|couple of)?\s*(hours?|hrs?|minutes|mins?)\b/.exec(
      s,
    );
  if (m) {
    const n = numWord(m[1]);
    const unit = /^h/.test(m[2]) ? HOUR : MIN;
    return { ms: n * unit, raw: m[0] };
  }
  return null;
}

const EOD = /\b(eod|end of (?:the )?day|close of business|cob)\b/;

/** Calendar date (y, m, d) in `tz` shifted by `offsetDays`. */
function shiftedDate(post: Date, tz: string, offsetDays: number) {
  const w = wallTime(post, tz);
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + offsetDays));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), weekday: w.weekday };
}

function resolveDayOffset(ref: DayRef | null, post: Date, tz: string): number {
  if (!ref) return 0;
  if (ref.kind === "offset") return ref.offset ?? 0;
  if (ref.kind === "tonight") return 0;
  const today = wallTime(post, tz).weekday;
  return ((ref.weekday ?? today) - today + 7) % 7;
}

/**
 * Keep only sentences that announce a reset landing: an eligible sentence that
 * names the reset ("reset", "lands", "another one"...), plus at most the one
 * sentence right after it ("Tomorrow there is another one. Lands by 4pm PST.").
 * In a post that also reports a completed reset, the anchor must be clearly
 * forward-looking (tomorrow / again / another one / landing...).
 */
function anchoredSentences(sentences: string[], requireStrong: boolean): string[] {
  const out: string[] = [];
  let prevAnchored = false;
  for (const s of sentences) {
    if (!isFutureEligible(s)) {
      prevAnchored = false;
      continue;
    }
    const anchored = ANCHOR.test(s) && (!requireStrong || STRONG_FUTURE.test(s));
    if (anchored) {
      out.push(s);
      prevAnchored = true;
    } else if (prevAnchored && CONTINUATION.test(s)) {
      out.push(s);
      prevAnchored = false;
    } else prevAnchored = false;
  }
  return out;
}

export function parseFuture(
  sentences: string[],
  post: Date,
  cfg: TimingConfig = DEFAULT_TIMING,
  requireStrong = false,
): FutureTime | null {
  const eligible = anchoredSentences(sentences, requireStrong);
  if (eligible.length === 0) return null;
  const joined = eligible.join(" ");

  const clamp = (d: Date) => new Date(Math.max(d.getTime(), post.getTime()));

  // 1. Durations: "within the hour", "in 2 hours".
  const dur = findDuration(joined);
  if (dur) {
    return {
      deadline: new Date(post.getTime() + dur.ms),
      earliest: post,
      precision: "within",
      hasClock: true,
      tz: "UTC",
      tzAssumed: false,
      phrase: `said "${dur.raw}"`,
    };
  }

  const dayRef = findDayRef(joined);
  const clock = findClock(joined);

  // 2. Clock time, with or without a day word.
  if (clock) {
    const tz = clock.tz ?? PACIFIC;
    let offset = resolveDayOffset(dayRef, post, tz);
    const at = (off: number) => {
      const day = shiftedDate(post, tz, off);
      return zonedToUtc(day.y, day.m, day.d, clock.hour, clock.minute, tz);
    };
    let deadline = at(offset);
    // No day word and the time already passed today: it means the next one.
    if (!dayRef && deadline.getTime() < post.getTime() - 30 * MIN) {
      offset += 1;
      deadline = at(offset);
    }
    let earliest: Date;
    let precision: Precision;
    if (clock.qualifier === "by") {
      precision = "by";
      earliest = clamp(new Date(deadline.getTime() - cfg.vagueLeadHours * HOUR));
    } else if (clock.qualifier === "around") {
      precision = "around";
      earliest = clamp(new Date(deadline.getTime() - cfg.aroundBufferMin * MIN));
    } else {
      precision = "exact";
      earliest = clamp(new Date(deadline.getTime() - cfg.exactBufferMin * MIN));
    }
    const dayWord = dayRef ? `${dayRef.raw} ` : "";
    const qual = clock.qualifier === "exact" ? "" : `${clock.qualifier} `;
    return {
      deadline,
      earliest,
      precision,
      hasClock: true,
      tz,
      tzAssumed: clock.tz === null,
      phrase: `said "${dayWord}${qual}${clock.raw}"${clock.tz ? "" : " (zone assumed PT)"}`,
    };
  }

  // 3. "by EOD", "tomorrow", "tonight", "on Tuesday": no clock time.
  const eod = EOD.exec(joined);
  if (eod || dayRef) {
    const tz = PACIFIC;
    const offset = resolveDayOffset(dayRef, post, tz);
    const day = shiftedDate(post, tz, offset);
    const deadline = zonedToUtc(day.y, day.m, day.d, 23, 59, tz);
    const startHour = dayRef?.kind === "tonight" ? 17 : cfg.dayStartHourPacific;
    const earliest = clamp(zonedToUtc(day.y, day.m, day.d, startHour, 0, tz));
    const words = [dayRef?.raw, eod?.[0]].filter(Boolean).join(" ");
    return {
      deadline,
      earliest,
      precision: eod ? "eod" : "day",
      hasClock: false,
      tz,
      tzAssumed: true,
      phrase: `said "${words}" (end of day PT)`,
    };
  }
  return null;
}

/** Count "reset" words that are not part of "banked reset". */
function hasRegularResetWord(s: string): boolean {
  const re = /\b(\w+)?\s*\breset(s|ting)?\b/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m[1] !== "banked") return true;
  }
  return false;
}

export function analyzeText(text: string, post: Date, cfg: TimingConfig = DEFAULT_TIMING): TextAnalysis {
  const norm = normalize(text);
  const original = splitSentences(norm);
  const correction = afterDenial(original);
  const sentences = correction ?? original;
  const banked = BANKED.test(norm);
  const regularReset = hasRegularResetWord(norm);
  const globalWords = GLOBAL_WORDS.test(norm);
  const planOnly = restrictedPlan(sentences);
  const nonBankedSentences = sentences.filter((s) => !BANKED.test(s));
  const completion = nonBankedSentences.some((s) => COMPLETION.test(s) && !STRONG_FUTURE.test(s));
  // After a denial require a new reset claim. An unrelated change to "limits" cannot override it.
  const claims = correction
    ? sentences.filter(
        (s, i) => CORRECTION.test(s) || (i > 0 && CORRECTION.test(sentences[i - 1]) && CONTINUATION.test(s)),
      )
    : sentences;
  // Banked-only sentences must not create a regular-reset deadline.
  // parseFuture only reads sentences that match ANCHOR, so a text without any
  // anchor word has no future time: skip it (saves CPU on plain replies).
  const future = !ANCHOR.test(norm)
    ? null
    : parseFuture(
        banked
          ? claims.filter((s) => !BANKED.test(s) || hasRegularResetWord(s.replace(/banked reset/g, "")))
          : claims,
        post,
        cfg,
        completion,
      );
  const denied = correction !== null && !future?.hasClock;
  return {
    regularReset,
    banked,
    globalWords,
    planOnly,
    denied,
    future: denied ? null : future,
    completion,
    tease: TEASE.test(norm),
    hedged: HEDGE.test(norm),
    outage: OUTAGE.test(norm),
  };
}
