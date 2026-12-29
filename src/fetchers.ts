// HTTP fetchers for both sources. GET only, identifying User-Agent, short timeouts,
// Retry-After honoured. Failures are returned as { ok: false } snapshots, never thrown.

import { CODEX_RESET_BASE, normalizeCodexReset } from "./sources/codexReset";
import { DIDRESET_BASE, normalizeDidResetCsv, normalizeDidResetJson } from "./sources/didReset";
import type { SourceName, SourceSnapshot } from "./types";

const TIMEOUT_MS = 8000;

async function getJson(url: string, ua: string, fetcher: typeof fetch): Promise<any> {
  const res = await fetcher(url, {
    headers: { "user-agent": ua, accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 429) throw new RateLimited(res.headers.get("retry-after"));
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

async function getText(url: string, ua: string, fetcher: typeof fetch): Promise<string> {
  const res = await fetcher(url, { headers: { "user-agent": ua }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 429) throw new RateLimited(res.headers.get("retry-after"));
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

export class RateLimited extends Error {
  constructor(public retryAfter: string | null) {
    super(`HTTP 429 (Retry-After: ${retryAfter ?? "?"})`);
  }
}

/** Normalize the two legacy HTTP-date forms to the standard GMT form before parsing. */
function httpDate(value: string, now: Date): Date | null {
  const asctime = /^(\w{3}) (\w{3}) ( \d|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  if (asctime) {
    const [, day, month, date, time, year] = asctime;
    value = `${day}, ${date.trim().padStart(2, "0")} ${month} ${year} ${time} GMT`;
  }
  const rfc850 =
    /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      value,
    );
  if (rfc850) {
    const [, day, date, month, yy, time] = rfc850;
    const cutoff = now.getUTCFullYear() + 50;
    const year = cutoff - ((cutoff - Number(yy)) % 100);
    value = `${day.slice(0, 3)}, ${date} ${month} ${year} ${time} GMT`;
  }
  // IMF-fixdate always has 29 characters, including the four-digit year.
  if (value.length !== 29) return null;
  // Date alone accepts fractions, signed numbers and impossible calendar dates.
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toUTCString() === value ? date : null;
}

function retryAfterIso(e: unknown, now: Date): string | null {
  if (!(e instanceof RateLimited)) return null;
  const value = e.retryAfter?.trim() ?? "";
  const retry = /^\d+$/.test(value) ? new Date(now.getTime() + Number(value) * 1000) : httpDate(value, now);
  return retry && Number.isFinite(retry.getTime())
    ? retry.toISOString()
    : new Date(now.getTime() + 300_000).toISOString();
}

function failed(source: SourceName, e: unknown, now: Date): SourceSnapshot {
  return {
    source,
    ok: false,
    error: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200),
    fetchedAt: now.toISOString(),
    events: [],
    retryAfter: retryAfterIso(e, now),
  };
}

export async function fetchCodexReset(
  ua: string,
  now: Date,
  fetcher: typeof fetch = fetch,
): Promise<SourceSnapshot> {
  try {
    // One request per minute: /api/feed carries the posts, the timeline rows and
    // the headline signal. /api/forecast is not polled (docs: poll once a minute).
    const feed = await getJson(`${CODEX_RESET_BASE}/api/feed`, ua, fetcher);
    return normalizeCodexReset(feed, null, now);
  } catch (e) {
    return failed("codex-reset", e, now);
  }
}

export async function fetchDidReset(
  ua: string,
  now: Date,
  fetcher: typeof fetch = fetch,
): Promise<SourceSnapshot> {
  let jsonError: unknown;
  try {
    const body = await getJson(`${DIDRESET_BASE}/api/timeline?provider=codex&limit=50`, ua, fetcher);
    return normalizeDidResetJson(body, now);
  } catch (e) {
    if (e instanceof RateLimited) return failed("didreset", e, now);
    jsonError = e;
  }
  // The JSON route sometimes answers 500 while the CSV export still works.
  try {
    const csv = await getText(`${DIDRESET_BASE}/api/timeline.csv?provider=codex&limit=50`, ua, fetcher);
    const snap = normalizeDidResetCsv(csv, now);
    snap.error = `json failed: ${jsonError instanceof Error ? jsonError.message : String(jsonError)}`.slice(
      0,
      200,
    );
    return snap;
  } catch (e) {
    return failed("didreset", e, now);
  }
}
