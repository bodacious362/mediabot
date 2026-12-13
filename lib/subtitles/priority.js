// info.yaml's subtitle_priority: which titles get their missing subtitles first.
// Set by hand; a title without one (or with an unknown one) is normal.
export const SUBTITLE_PRIORITIES = ["high", "normal", "low"];

export function parseSubtitlePriority(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return SUBTITLE_PRIORITIES.includes(v) ? v : "normal";
}

/**
 * The queue priority (lowest first) of a job that would have `base` (1-9) by itself:
 * every high one comes before every normal one, and those before every low one.
 * High ones stay above 0, so the nightly scan still goes first.
 */
export function queuePriority(base, level) {
  if (level === "high") return base / 10;
  return level === "low" ? base + 10 : base;
}
