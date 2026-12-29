export type SourceName = "codex-reset" | "didreset";

export type Category =
  | "BURN_NOW_SHORT_FUSE"
  | "BURN_WINDOW_OPEN"
  | "BANKED_DO_NOT_BURN"
  | "ALREADY_LANDED"
  | "CONFLICT"
  | "TEASE_WATCH"
  | "OUTAGE_NOT_LIMIT"
  | "IGNORE";

/** One item from one source, normalized. Field names follow the project spec. */
export interface NormEvent {
  source: SourceName;
  /** X post id when the item is a post (both sources use it), else the site's own id. */
  id: string;
  /**
   * The source's own label. codex-reset: "reset_announcement" | "reset_related" (Tibo
   * posts), "context" (unclaimed posts), "reset" | "credits" | "boost" | "unlock"
   * (timeline rows). didreset: "reset" | "banked" | "tease" | "boost" | "promo".
   */
  kind: string;
  /** ISO time the post was published (decoded from the post id when possible). */
  announced_at: string;
  /** ISO earliest plausible landing time; filled in by the classifier. */
  reset_at: string | null;
  /** "global", "plan:<name>" or "unknown". */
  scope: string;
  text: string;
  url: string | null;
  /** post = raw Tibo post, row = tracker's history row, context = display-only post. */
  role: "post" | "row" | "context";
  bankedState?: string | null;
  verified?: boolean;
  /** didreset effectiveAt, when the source names a later effective time. */
  effectiveAt?: string | null;
  /** Feed observation of a landed reset, which can be later than the X post. */
  observedAt?: string;
}

export interface WatchSignal {
  postId: string | null;
  active: boolean;
  targetAt: string | null;
  startAt: string | null;
  endAt: string | null;
  score: number | null;
  summary: string;
}

export interface SourceSnapshot {
  source: SourceName;
  ok: boolean;
  error?: string;
  /** Which endpoint delivered the data, e.g. "json" or "csv-fallback". */
  via?: string;
  fetchedAt: string;
  events: NormEvent[];
  /** Latest time this source says a regular reset LANDED. */
  lastResetAt?: string | null;
  /** codex-reset only: the live Watch alert (a strong, timed reset signal). */
  watch?: WatchSignal | null;
  /** codex-reset only: 24h probability (%), used for TEASE_WATCH logging only. */
  prob24?: number | null;
  /** codex-reset only: Tibo context state, e.g. QUIET / TEASE. */
  contextState?: string | null;
  /** Retry-After from a 429, ISO. */
  retryAfter?: string | null;
}
