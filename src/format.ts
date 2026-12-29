// Turns a verdict into a phone notification: title = line 1, body = lines 2-4.

import type { Verdict, Stance } from "./classify";
import { durationLabel, localLabel } from "./time";
import type { Category } from "./types";

export interface PushMessage {
  title: string;
  /** Lines 2-4, joined by "\n". */
  message: string;
  priority: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  click: string;
  actions: Array<{ action: "view"; label: string; url: string; clear?: boolean }>;
}

export const LINKS = {
  codexReset: "https://codex-reset.com/",
  didreset: "https://didreset.com/codex",
  x: "https://x.com/thsottiaux",
};

const LINK_LINE = "codex-reset.com | didreset.com/codex | x.com/thsottiaux";

const LABEL: Partial<Record<Category, string>> = {
  BURN_NOW_SHORT_FUSE: "Reset soon",
  BURN_WINDOW_OPEN: "Reset announced",
  BANKED_DO_NOT_BURN: "Banked reset",
  ALREADY_LANDED: "Reset reported",
  CONFLICT: "Conflicting reports",
};

const TAGS: Partial<Record<Category, string[]>> = {
  BURN_NOW_SHORT_FUSE: ["fire"],
  BURN_WINDOW_OPEN: ["hourglass_flowing_sand"],
  BANKED_DO_NOT_BURN: ["tickets"],
  ALREADY_LANDED: ["white_check_mark"],
  CONFLICT: ["warning"],
};

function stanceText(name: string, s: Stance): string {
  switch (s) {
    case "upcoming":
      return `${name} (announced)`;
    case "reset":
      return `${name} (reset)`;
    case "banked":
      return `${name} (banked)`;
    case "other":
      return `${name} (other)`;
    case "down":
      return `${name} down`;
    case "lagging":
      return `${name} lagging`;
    default:
      return `${name} silent`;
  }
}

export function sourceLine(v: Verdict): string {
  const cr = v.stances["codex-reset"];
  const dr = v.stances.didreset;
  return `${stanceText("codex-reset", cr)} + ${stanceText("didreset", dr)} · ${v.confidence} confidence`;
}

function postUrl(v: Verdict): string {
  // Do not forward arbitrary URLs from third-party feeds to a phone.
  return v.postId && /^\d{15,22}$/.test(v.postId) ? `${LINKS.x}/status/${v.postId}` : LINKS.codexReset;
}

export function formatAlert(
  v: Verdict,
  now: Date,
  opts: { updated?: boolean; timeZone?: string } = {},
): PushMessage {
  const local = (d: Date) => localLabel(d, now, opts.timeZone);
  const label = LABEL[v.category] ?? v.category;
  const prefix = opts.updated ? "UPDATED · " : "";
  let title = `${prefix}${label}`;
  let line2 = "";
  const resetAt = v.reset_at ? new Date(v.reset_at) : null;
  const deadline = v.deadline_at ? new Date(v.deadline_at) : null;
  const noClock = v.precision === "day" || v.precision === "eod";
  const upcoming = v.category === "BURN_NOW_SHORT_FUSE" || v.category === "BURN_WINDOW_OPEN";
  if (upcoming && deadline) {
    if (noClock) {
      title += " · No exact time";
      line2 = `Only the day was announced. The Pacific day ends at ${local(deadline)}.`;
    } else if (resetAt && resetAt > now) {
      const exact = v.precision === "exact";
      title += ` · ${exact ? "At" : "From"} ${local(resetAt)} (${durationLabel(resetAt.getTime() - now.getTime())} left)`;
      line2 = exact
        ? "The announcement gives a specific time."
        : `Estimated start. The announced target is ${local(deadline)}.`;
    } else {
      title += ` · By ${local(deadline)} (${durationLabel(deadline.getTime() - now.getTime())} left)`;
      line2 = "The reset could arrive at any time.";
    }
    line2 += " Check your remaining quota in Codex.";
  } else if (v.category === "BANKED_DO_NOT_BURN") {
    line2 = "A banked reset waits for you to redeem it. There is no need to use your quota early.";
  } else if (v.category === "ALREADY_LANDED") {
    const presumed = v.reasons.some((reason) => reason.includes("presumed"));
    if (presumed) title = "Reset window closed";
    line2 = presumed
      ? "The deadline passed without confirmation. Check your account in Codex."
      : "A tracker reported the reset. Check your account in Codex to confirm.";
  } else if (v.category === "CONFLICT") {
    line2 = "The reports disagree on the timing or type of reset. Check the original post.";
  }

  return {
    title,
    message: [line2, sourceLine(v), LINK_LINE].join("\n"),
    priority: v.category === "BURN_NOW_SHORT_FUSE" ? 5 : v.category === "BURN_WINDOW_OPEN" ? 3 : 2,
    tags: TAGS[v.category] ?? [],
    click: postUrl(v),
    actions: [
      { action: "view", label: "codex-reset", url: LINKS.codexReset },
      { action: "view", label: "didreset", url: LINKS.didreset },
      { action: "view", label: "X post", url: postUrl(v) },
    ],
  };
}

export function formatSimple(
  title: string,
  lines: string[],
  priority: PushMessage["priority"],
  tags: string[] = [],
): PushMessage {
  return {
    title,
    message: [...lines, LINK_LINE].slice(0, 3).join("\n"),
    priority,
    tags,
    click: LINKS.codexReset,
    actions: [],
  };
}
