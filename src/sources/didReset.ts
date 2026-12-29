// didreset.com adapter. Documented public GET routes only:
//   /api/timeline?provider=codex&limit=N   JSON (primary)
//   /api/timeline.csv?provider=codex&limit=N   same rows as CSV (fallback)
// Docs: https://didreset.com/api-docs  (CC BY 4.0, edge-cached 60 s).

import { snowflakeTime } from "../time";
import type { NormEvent, SourceSnapshot } from "../types";

export const DIDRESET_BASE = "https://didreset.com";

type Json = Record<string, any>;

function postTime(id: string, fallback: unknown): string {
  const t = snowflakeTime(id);
  if (t) return t.toISOString();
  const d = typeof fallback === "string" ? new Date(fallback) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : new Date(0).toISOString();
}

function toEvent(e: {
  id: string;
  kind: string;
  scope: string;
  announcedAt: string;
  effectiveAt?: string | null;
  summary: string;
  sourceUrl: string | null;
  verified?: boolean;
}): NormEvent {
  return {
    source: "didreset",
    id: e.id,
    kind: e.kind,
    announced_at: postTime(e.id, e.announcedAt),
    reset_at: null,
    scope: e.scope || "unknown",
    text: e.summary ?? "",
    url: e.sourceUrl,
    role: "row",
    verified: e.verified,
    effectiveAt: e.effectiveAt ?? null,
  };
}

function lastLanded(events: NormEvent[]): string | null {
  // didreset kind=reset = an account-wide reset (it may be the announcement post).
  let best: string | null = null;
  for (const e of events) if (e.kind === "reset" && (!best || e.announced_at > best)) best = e.announced_at;
  return best;
}

export function normalizeDidResetJson(body: Json, fetchedAt: Date): SourceSnapshot {
  if (!body || !Array.isArray(body.events)) throw new Error("didreset timeline: missing events[]");
  const events = (body.events as Json[])
    .filter((e) => e && typeof e.id === "string" && (e.provider ?? "codex") === "codex")
    .map((e) =>
      toEvent({
        id: e.id,
        kind: String(e.kind),
        scope: String(e.scope ?? "unknown"),
        announcedAt: e.announcedAt,
        effectiveAt: e.effectiveAt ?? null,
        summary: String(e.summary ?? ""),
        sourceUrl: typeof e.sourceUrl === "string" ? e.sourceUrl : null,
        verified: e.verified === true,
      }),
    );
  return {
    source: "didreset",
    ok: true,
    via: "json",
    fetchedAt: fetchedAt.toISOString(),
    events,
    lastResetAt: lastLanded(events),
  };
}

/** Minimal RFC 4180 parser: quoted fields, doubled quotes, CRLF, line breaks in quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0] !== "");
}

export function normalizeDidResetCsv(text: string, fetchedAt: Date): SourceSnapshot {
  const rows = parseCsv(text);
  const header = rows.shift();
  if (!header || !header.includes("id") || !header.includes("kind")) {
    throw new Error("didreset csv: unexpected header");
  }
  const col = (name: string) => header.indexOf(name);
  const events = rows
    .filter((r) => (r[col("provider")] ?? "codex") === "codex")
    .map((r) =>
      toEvent({
        id: r[col("id")],
        kind: r[col("kind")],
        scope: r[col("scope")] ?? "unknown",
        announcedAt: r[col("date")],
        summary: r[col("summary")] ?? "",
        sourceUrl: r[col("source_url")] || null,
      }),
    );
  return {
    source: "didreset",
    ok: true,
    via: "csv-fallback",
    fetchedAt: fetchedAt.toISOString(),
    events,
    lastResetAt: lastLanded(events),
  };
}
