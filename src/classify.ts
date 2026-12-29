// Core logic: merge both sources per X post, decide what each signal means.
// Pure: (snapshots, now, config) -> verdicts. No I/O.

import {
  analyzeText,
  DEFAULT_TIMING,
  type FutureTime,
  type Precision,
  type TextAnalysis,
  type TimingConfig,
} from "./parse";
import { dateKey, HOUR, MIN, PACIFIC } from "./time";
import type { Category, NormEvent, SourceName, SourceSnapshot } from "./types";

export type Stance = "upcoming" | "reset" | "banked" | "other" | "absent" | "down" | "lagging";

export interface ClassifyConfig {
  timing: TimingConfig;
  /** Below this many hours left: BURN_NOW_SHORT_FUSE. */
  shortFuseHours: number;
  /** Posts older than this cannot open a burn window. */
  lookbackHours: number;
  /** Banked posts older than this are not pushed. */
  bankedMaxAgeHours: number;
  /** Sources disagreeing on the time by more than this = conflict. */
  timeConflictHours: number;
  /** A completion post counts for an event if it comes after (earliest - this). */
  completionLeadHours: number;
  /** didreset is "lagging" if its newest reset is this much older than codex-reset's. */
  lagHours: number;
}

export const DEFAULT_CLASSIFY: ClassifyConfig = {
  timing: DEFAULT_TIMING,
  shortFuseHours: 4,
  lookbackHours: 72,
  bankedMaxAgeHours: 24,
  timeConflictHours: 3,
  completionLeadHours: 6,
  lagHours: 24,
};

export interface Verdict {
  /** Dedup key: burn:<PT date> | banked:<post> | tease:<...> | outage:<post> | ignore:<post>. */
  key: string;
  category: Category;
  postId: string | null;
  postIds: string[];
  announced_at: string | null;
  /** Earliest plausible landing (ISO). */
  reset_at: string | null;
  /** Latest promised time (ISO). */
  deadline_at: string | null;
  precision: Precision | null;
  phrase: string | null;
  confidence: "high" | "medium" | "low";
  stances: Record<SourceName, Stance>;
  reasons: string[];
  text: string;
  url: string | null;
}

interface Post {
  id: string;
  time: Date;
  cr: NormEvent[];
  dr: NormEvent[];
  analysis: MergedAnalysis;
  /** Raw post text when available, else the best summary. */
  text: string;
  url: string | null;
  contextOnly: boolean;
}

const SOURCE_PRIORITY = (e: NormEvent) =>
  e.source === "codex-reset" && e.role === "post"
    ? 0
    : e.source === "didreset"
      ? 1
      : e.role === "row"
        ? 2
        : 3;

interface MergedAnalysis extends TextAnalysis {
  /** Every deadline found, one per source text (to spot disagreements). */
  futures: FutureTime[];
}

/**
 * analyzeText is pure (text, post time, timing), and the same posts come back
 * every minute, so a running isolate keeps the results. Nothing mutates them.
 */
const analysisCache = new Map<string, TextAnalysis>();
const ANALYSIS_CACHE_MAX = 500;
function cachedAnalysis(text: string, time: Date, timing: ClassifyConfig["timing"]): TextAnalysis {
  const key = `${time.getTime()}|${timing.vagueLeadHours}|${timing.exactBufferMin}|${timing.aroundBufferMin}|${timing.dayStartHourPacific}|${text}`;
  let a = analysisCache.get(key);
  if (!a) {
    a = analyzeText(text, time, timing);
    if (analysisCache.size >= ANALYSIS_CACHE_MAX) analysisCache.clear();
    analysisCache.set(key, a);
  }
  return a;
}

function mergeAnalyses(items: NormEvent[], time: Date, cfg: ClassifyConfig): MergedAnalysis {
  const sorted = [...items].sort((a, b) => SOURCE_PRIORITY(a) - SOURCE_PRIORITY(b));
  const all = sorted.filter((e) => e.text).map((e) => ({ e, a: cachedAnalysis(e.text, time, cfg.timing) }));
  // Display-only context posts never provide a deadline.
  const timed = all.find((x) => x.a.future && x.e.role !== "context");
  return {
    regularReset: all.some((x) => x.a.regularReset),
    banked: all.some((x) => x.a.banked),
    globalWords: all.some((x) => x.a.globalWords),
    // A structured restriction still applies when the tracker omits its summary.
    planOnly:
      items.find((e) => /^plan:\S+/i.test(e.scope))?.scope.slice(5) ??
      all.find((x) => x.a.planOnly)?.a.planOnly ??
      null,
    denied: all.some((x) => x.e.role !== "context" && x.a.denied),
    future: timed?.a.future ?? null,
    completion: all.some((x) => x.a.completion),
    tease: all.some((x) => x.a.tease),
    hedged: all.some((x) => x.a.hedged),
    outage: all.some((x) => x.a.outage),
    futures: all.filter((x) => x.a.future && x.e.role !== "context").map((x) => x.a.future!),
  };
}

/**
 * Group events by post and read their wording. Posts older than `minTime` are
 * skipped: no rule looks at them (burn, tease and completion checks use the
 * lookback window, banked alerts a shorter one), and reading every old post
 * would cost CPU time the free plan does not have.
 */
function buildPosts(snaps: SourceSnapshot[], cfg: ClassifyConfig, minTime: number): Map<string, Post> {
  const byId = new Map<string, { cr: NormEvent[]; dr: NormEvent[] }>();
  for (const s of snaps) {
    if (!s.ok) continue;
    for (const e of s.events) {
      if (new Date(e.announced_at).getTime() < minTime) continue;
      const slot = byId.get(e.id) ?? { cr: [], dr: [] };
      (e.source === "codex-reset" ? slot.cr : slot.dr).push(e);
      byId.set(e.id, slot);
    }
  }
  const posts = new Map<string, Post>();
  for (const [id, slot] of byId) {
    const items = [...slot.cr, ...slot.dr];
    const time = new Date(items[0].announced_at);
    const best = [...items].sort((a, b) => SOURCE_PRIORITY(a) - SOURCE_PRIORITY(b))[0];
    posts.set(id, {
      id,
      time,
      cr: slot.cr,
      dr: slot.dr,
      analysis: mergeAnalyses(items, time, cfg),
      text: best.text,
      url: items.find((e) => e.url)?.url ?? null,
      contextOnly: items.every((e) => e.role === "context"),
    });
  }
  return posts;
}

function activeWatch(p: Post, snap: SourceSnapshot | undefined) {
  return snap?.ok && snap.watch?.active && snap.watch.postId === p.id ? snap.watch : null;
}

function crStance(p: Post, snap: SourceSnapshot | undefined): Stance {
  if (!snap || !snap.ok) return "down";
  const claims = p.cr.filter((e) => e.role !== "context");
  if (claims.length === 0) return "absent";
  if (claims.some((e) => e.bankedState || e.kind === "credits")) return "banked";
  if (activeWatch(p, snap)) return "upcoming";
  if (claims.some((e) => e.kind === "reset_announcement")) return "upcoming";
  if (claims.some((e) => e.kind === "reset_related" || e.kind === "reset")) return "reset";
  return "other";
}

// Date.parse alone silently rolls February 29 on a non-leap year into March.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
function timestamp(value: string): number {
  if (typeof value !== "string" || !ISO_TIME.test(value)) return NaN;
  if (new Date(value.slice(0, 10)).getUTCDate() !== Number(value.slice(8, 10))) return NaN;
  return Date.parse(value);
}

function drStance(p: Post, snap: SourceSnapshot | undefined, lagging: boolean, now: Date): Stance {
  if (!snap || !snap.ok) return "down";
  if (p.dr.length === 0) return lagging ? "lagging" : "absent";
  if (p.dr.some((e) => e.kind === "banked")) return "banked";
  if (p.dr.some((e) => e.kind === "tease")) return "upcoming";
  if (p.dr.some((e) => e.effectiveAt && timestamp(e.effectiveAt) > now.getTime())) return "upcoming";
  if (p.dr.some((e) => e.kind === "reset")) return "reset";
  return "other";
}

const supportive = (s: Stance) => s === "upcoming" || s === "reset";
const contradicts = (s: Stance) => s === "banked" || s === "other";

/** True when didreset's newest reset is far behind codex-reset's last landed reset. */
export function didresetLagging(snaps: SourceSnapshot[], cfg: ClassifyConfig = DEFAULT_CLASSIFY): boolean {
  const cr = snaps.find((s) => s.source === "codex-reset" && s.ok);
  const dr = snaps.find((s) => s.source === "didreset" && s.ok);
  if (!cr?.lastResetAt || !dr) return false;
  const drNewest = dr.events.reduce((m, e) => (e.announced_at > m ? e.announced_at : m), "");
  if (!drNewest) return true;
  return new Date(cr.lastResetAt).getTime() - new Date(drNewest).getTime() > cfg.lagHours * HOUR;
}

interface Candidate {
  post: Post;
  future: FutureTime;
  cr: Stance;
  dr: Stance;
  reasons: string[];
  category: Category;
  confidence: "high" | "medium" | "low";
}

function completionFor(
  c: { post: Post; future: FutureTime },
  posts: Map<string, Post>,
  crSnap: SourceSnapshot | undefined,
  cfg: ClassifyConfig,
  nowMs: number,
): string | null {
  const after = c.post.time.getTime();
  const notBefore = c.future.earliest.getTime() - cfg.completionLeadHours * HOUR;
  const inWindow = (t: number) => t > after && t >= notBefore && t <= nowMs;
  // The feed aggregate repeats a row. Check each observation with its own post
  // below, reserving the aggregate fallback for sources without row metadata.
  const reported = crSnap?.ok ? crSnap.lastResetAt : null;
  const lastReset = reported ? timestamp(reported) : NaN;
  let useLastReset = inWindow(lastReset) && !crSnap?.events.some((e) => e.observedAt === reported);
  for (const q of posts.values()) {
    const t = q.time.getTime();
    const a = q.analysis;
    // Wait for the latest valid effective time. If every supplied time is broken,
    // the publication time alone cannot establish that the reset has landed.
    let hasEffective = false;
    let effective = -Infinity;
    let matchesTime = lastReset === t;
    for (const e of q.dr) {
      if (e.kind !== "reset" || e.effectiveAt == null) continue;
      hasEffective = true;
      const time = timestamp(e.effectiveAt);
      if (!Number.isFinite(time)) continue;
      if (time === lastReset) matchesTime = true;
      effective = Math.max(effective, time);
    }
    if (a.denied || a.planOnly || t > nowMs || (hasEffective && !inWindow(effective))) {
      if (matchesTime) useLastReset = false;
      continue;
    }
    for (const e of q.cr) {
      if (!e.observedAt || !inWindow(timestamp(e.observedAt))) continue;
      // An older post can confirm a newer update only if both target the same
      // Pacific reset day. A late observation alone does not link two events.
      if (t < after) {
        let resetDate = a.future?.deadline;
        if (!resetDate && !a.completion) {
          const target = activeWatch(q, crSnap)?.targetAt;
          if (target) resetDate = new Date(target);
          else if (hasEffective) resetDate = new Date(effective);
        }
        if (!resetDate || dateKey(resetDate, PACIFIC) !== dateKey(c.future.deadline, PACIFIC)) continue;
      }
      return `codex-reset observed reset ${q.id} at ${e.observedAt}`;
    }
    const landedAt = hasEffective ? effective : t;
    if (q.id === c.post.id || t <= after || !inWindow(landedAt)) continue;
    const drLanded = q.dr.some((e) => e.kind === "reset") && !a.future;
    if ((a.completion && !(a.banked && !a.regularReset)) || drLanded) {
      return `completion post ${q.id} at ${new Date(landedAt).toISOString()}`;
    }
  }
  return useLastReset ? `codex-reset last_reset_at ${reported}` : null;
}

function stancesOf(cr: Stance, dr: Stance): Record<SourceName, Stance> {
  return { "codex-reset": cr, didreset: dr };
}

export function classify(
  snaps: SourceSnapshot[],
  now: Date,
  cfg: ClassifyConfig = DEFAULT_CLASSIFY,
): Verdict[] {
  const crSnap = snaps.find((s) => s.source === "codex-reset");
  const drSnap = snaps.find((s) => s.source === "didreset");
  const lagging = didresetLagging(snaps, cfg);
  const nowMs = now.getTime();
  const lookbackStart = nowMs - cfg.lookbackHours * HOUR;
  const posts = buildPosts(snaps, cfg, nowMs - Math.max(cfg.lookbackHours, cfg.bankedMaxAgeHours) * HOUR);
  const verdicts: Verdict[] = [];
  const handled = new Set<string>();

  // ---- 1. Upcoming regular resets (burn candidates) ----
  const candidates: Candidate[] = [];
  for (const p of posts.values()) {
    if (p.contextOnly || p.time.getTime() < lookbackStart || p.time.getTime() > nowMs) continue;
    const a = p.analysis;
    if (a.denied) continue; // Neither a tracker summary nor a Watch can override a denial.
    const cr = crStance(p, crSnap);
    const dr = drStance(p, drSnap, lagging, now);
    const resetRelevant = a.regularReset || supportive(cr) || supportive(dr);
    let future = a.future;
    const reasons: string[] = [];

    const watch = activeWatch(p, crSnap);
    if (!future && watch?.targetAt) {
      const deadline = new Date(watch.targetAt);
      const start = watch.startAt
        ? new Date(watch.startAt)
        : new Date(deadline.getTime() - cfg.timing.vagueLeadHours * HOUR);
      future = {
        deadline,
        earliest: new Date(Math.max(start.getTime(), p.time.getTime())),
        precision: "by",
        hasClock: true,
        tz: "UTC",
        tzAssumed: false,
        phrase: "codex-reset Watch window",
      };
      reasons.push("time from codex-reset Watch window");
    }
    if (!future || !resetRelevant) continue;
    if (a.banked && !a.regularReset) continue; // banked-only post: handled below

    handled.add(p.id);
    if (a.planOnly) reasons.push(`limited to plan "${a.planOnly}"`);
    const global = !a.planOnly;

    // Time disagreement between the source texts, or with a source's structured time.
    let timeConflict = false;
    const precise = (f: FutureTime) => f.precision === "exact" || f.precision === "around";
    for (const f of a.futures) {
      // Two stated clock times must agree within 1 h; vaguer ones within timeConflictHours.
      const tol = precise(f) && precise(future) ? HOUR : cfg.timeConflictHours * HOUR;
      if (Math.abs(f.deadline.getTime() - future.deadline.getTime()) > tol) {
        timeConflict = true;
        reasons.push(
          `source texts disagree: ${f.deadline.toISOString()} vs ${future.deadline.toISOString()}`,
        );
        break;
      }
    }
    if (watch?.targetAt && future.phrase !== "codex-reset Watch window") {
      const diff = Math.abs(new Date(watch.targetAt).getTime() - future.deadline.getTime());
      if (diff > cfg.timeConflictHours * HOUR) {
        timeConflict = true;
        reasons.push(`codex-reset Watch target ${watch.targetAt} vs post ${future.deadline.toISOString()}`);
      }
    }
    for (const e of p.dr) {
      if (!e.effectiveAt) continue;
      const diff = Math.abs(timestamp(e.effectiveAt) - future.deadline.getTime());
      if (diff > cfg.timeConflictHours * HOUR) {
        timeConflict = true;
        reasons.push(`didreset effectiveAt ${e.effectiveAt} vs post ${future.deadline.toISOString()}`);
      }
    }

    const explicit = future.hasClock && global;
    let category: Category;
    let confidence: "high" | "medium" | "low";
    if (contradicts(cr) || contradicts(dr) || timeConflict) {
      category = "CONFLICT";
      confidence = "low";
      if (contradicts(cr)) reasons.push(`codex-reset files it as ${cr}`);
      if (contradicts(dr)) reasons.push(`didreset files it as ${dr}`);
    } else if (!global) {
      category = "TEASE_WATCH";
      confidence = "low";
      reasons.push("not global: no burn alert");
    } else if (a.hedged) {
      category = "TEASE_WATCH";
      confidence = "low";
      reasons.push("hedged wording (maybe/might/how about): no burn alert");
    } else if (supportive(cr) && supportive(dr)) {
      category = "BURN_WINDOW_OPEN";
      confidence = "high";
      reasons.push("both sources agree");
    } else if (explicit && (supportive(cr) || supportive(dr))) {
      category = "BURN_WINDOW_OPEN";
      confidence = "medium";
      reasons.push(
        `explicit time, one source (${supportive(cr) ? "codex-reset" : "didreset"}); other ${supportive(cr) ? dr : cr}, no contradiction`,
      );
    } else if (!future.hasClock && a.regularReset && cr === "upcoming") {
      // A firm, dated post with no clock time ("We will reset again tomorrow"):
      // our parser reads a plain reset, codex-reset files it as an upcoming
      // announcement, and didreset does not contradict it (checked above).
      category = "BURN_WINDOW_OPEN";
      confidence = "low";
      reasons.push(`no clock time, firm wording; codex-reset files it as upcoming, didreset ${dr}`);
    } else {
      category = "TEASE_WATCH";
      confidence = "low";
      reasons.push(explicit ? "no source files it as a reset" : "vague time and only one source");
    }

    if (category === "BURN_WINDOW_OPEN" || category === "CONFLICT") {
      const landed = completionFor({ post: p, future }, posts, crSnap, cfg, nowMs);
      if (landed) {
        category = "ALREADY_LANDED";
        reasons.push(landed);
      } else if (nowMs >= future.deadline.getTime()) {
        // A burn needs a reset that is still in the future: past the deadline it is over.
        category = "ALREADY_LANDED";
        reasons.push(
          `deadline passed ${Math.round((nowMs - future.deadline.getTime()) / MIN)} min ago, presumed landed`,
        );
      } else if (category === "BURN_WINDOW_OPEN") {
        const left = future.earliest.getTime() - nowMs;
        if (left < cfg.shortFuseHours * HOUR) category = "BURN_NOW_SHORT_FUSE";
      }
    }
    candidates.push({ post: p, future, cr, dr, reasons, category, confidence });
  }

  // Group candidates that point at the same Pacific calendar day.
  const rank = (c: Candidate) =>
    (
      ({
        CONFLICT: 6,
        BURN_NOW_SHORT_FUSE: 5,
        BURN_WINDOW_OPEN: 5,
        ALREADY_LANDED: 3,
        TEASE_WATCH: 1,
      }) as Record<string, number>
    )[c.category] ?? 0;
  const groups = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const k = `burn:${dateKey(c.future.deadline, PACIFIC)}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  for (const [key, list] of groups) {
    list.sort(
      (a, b) =>
        rank(b) - rank(a) ||
        (b.confidence === "high" ? 1 : 0) - (a.confidence === "high" ? 1 : 0) ||
        b.post.time.getTime() - a.post.time.getTime(),
    );
    const rep = list[0];
    const burnMembers = list.filter((c) => c.category.startsWith("BURN_"));
    const earliest = burnMembers.length
      ? new Date(Math.min(...burnMembers.map((c) => c.future.earliest.getTime())))
      : rep.future.earliest;
    let category = rep.category;
    if (category.startsWith("BURN_")) {
      category =
        earliest.getTime() - nowMs < cfg.shortFuseHours * HOUR ? "BURN_NOW_SHORT_FUSE" : "BURN_WINDOW_OPEN";
    }
    verdicts.push({
      key,
      category,
      postId: rep.post.id,
      postIds: list.map((c) => c.post.id),
      announced_at: rep.post.time.toISOString(),
      reset_at: earliest.toISOString(),
      deadline_at: rep.future.deadline.toISOString(),
      precision: rep.future.precision,
      phrase: rep.future.phrase,
      confidence: rep.confidence,
      stances: stancesOf(rep.cr, rep.dr),
      reasons: rep.reasons,
      text: rep.post.text,
      url: rep.post.url,
    });
  }

  // ---- 2. Banked resets ----
  for (const p of posts.values()) {
    // Posts already judged above (burn, conflict, landed) get no second push.
    if (handled.has(p.id) || p.contextOnly || p.time.getTime() > nowMs) continue;
    const cr = crStance(p, crSnap);
    const dr = drStance(p, drSnap, lagging, now);
    const isBanked = p.analysis.banked || cr === "banked" || dr === "banked";
    if (!isBanked) continue;
    if (p.time.getTime() < nowMs - cfg.bankedMaxAgeHours * HOUR) continue;
    handled.add(p.id);
    verdicts.push({
      key: `banked:${p.id}`,
      category: "BANKED_DO_NOT_BURN",
      postId: p.id,
      postIds: [p.id],
      announced_at: p.time.toISOString(),
      reset_at: null,
      deadline_at: null,
      precision: null,
      phrase: null,
      confidence: cr === "banked" && dr === "banked" ? "high" : "medium",
      stances: stancesOf(cr, dr),
      reasons: [
        p.analysis.banked ? "post says banked" : "",
        cr === "banked" ? "codex-reset: banked" : "",
        dr === "banked" ? "didreset kind=banked" : "",
      ].filter(Boolean),
      text: p.text,
      url: p.url,
    });
  }

  // ---- 3. Teases, outages and noise (log only) ----
  for (const p of posts.values()) {
    if (handled.has(p.id) || p.time.getTime() < lookbackStart || p.time.getTime() > nowMs) continue;
    const a = p.analysis;
    const cr = crStance(p, crSnap);
    const dr = drStance(p, drSnap, lagging, now);
    let category: Category = "IGNORE";
    const reasons: string[] = [];
    if (a.denied) {
      reasons.push("reset denied");
    } else if (a.outage && !a.future) {
      category = "OUTAGE_NOT_LIMIT";
      reasons.push("outage wording, no reset time");
    } else if (
      !p.contextOnly &&
      (a.tease || dr === "upcoming" || cr === "upcoming") &&
      (a.regularReset || supportive(cr) || supportive(dr))
    ) {
      category = "TEASE_WATCH";
      reasons.push("reset hinted, no usable time");
    } else {
      reasons.push(
        p.contextOnly ? "display-only context post" : a.completion ? "completion post" : "no reset signal",
      );
    }
    verdicts.push({
      key: `${category === "IGNORE" ? "ignore" : category === "OUTAGE_NOT_LIMIT" ? "outage" : "tease"}:${p.id}`,
      category,
      postId: p.id,
      postIds: [p.id],
      announced_at: p.time.toISOString(),
      reset_at: null,
      deadline_at: null,
      precision: null,
      phrase: null,
      confidence: "low",
      stances: stancesOf(cr, dr),
      reasons,
      text: p.text,
      url: p.url,
    });
  }

  // Forecast-level hints from codex-reset (no post attached).
  if (crSnap?.ok) {
    const w = crSnap.watch;
    const hasBurn = verdicts.some((v) => v.category.startsWith("BURN_"));
    if (
      w?.active &&
      !hasBurn &&
      !verdicts.some((v) => v.postId && v.postId === w.postId && v.category !== "IGNORE")
    ) {
      verdicts.push(
        hint(
          `tease:watch:${w.postId ?? dateKey(now, PACIFIC)}`,
          `codex-reset Watch active (${w.score ?? "?"}%) but no usable time or post`,
          crSnap,
          now,
        ),
      );
    }
    if (crSnap.contextState === "TEASE" || (crSnap.prob24 ?? 0) >= 60) {
      verdicts.push(
        hint(
          `tease:forecast:${dateKey(now, PACIFIC)}`,
          `codex-reset forecast: context ${crSnap.contextState ?? "?"}, 24h ${crSnap.prob24 ?? "?"}%`,
          crSnap,
          now,
        ),
      );
    }
  }
  return verdicts;
}

function hint(key: string, reason: string, s: SourceSnapshot, now: Date): Verdict {
  return {
    key,
    category: "TEASE_WATCH",
    postId: s.watch?.postId ?? null,
    postIds: [],
    announced_at: now.toISOString(),
    reset_at: s.watch?.targetAt ?? null,
    deadline_at: s.watch?.targetAt ?? null,
    precision: null,
    phrase: null,
    confidence: "low",
    stances: { "codex-reset": "upcoming", didreset: "absent" },
    reasons: [reason],
    text: s.watch?.summary ?? "",
    url: null,
  };
}
