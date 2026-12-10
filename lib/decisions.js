import path from "node:path";

// Decision statuses:
//   auto     - only one plausible match; picked automatically
//   answered - the user picked a match
//   pending  - ambiguous (or no match); waiting for the user
//   skipped  - the user chose to leave this file out
export const STATUS = Object.freeze({
  AUTO: "auto",
  ANSWERED: "answered",
  PENDING: "pending",
  SKIPPED: "skipped"
});

export function decisionKey(db, filePath) {
  return `${db}|${filePath}`;
}

const normalize = name =>
  String(name).toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Bump when the scan starts recording more about candidates; unanswered
// questions from older scans are looked up again to pick up the new details.
// 4: TV episodes are grouped by show folder, and season folders are read better.
export const SCAN_DETAIL = 4;

// Minimum detection score (see lib/detect.js) for picking a match without asking.
// A title + year match scores about 1.0; a right title with a wrong year about 0.5.
export const MIN_AUTO_SCORE = { strict: 0.8, lenient: 0.55 };

/** Runtimes agree within 6 minutes or 6% (PAL speed-up, credits, cuts). */
export function runtimeMatches(fileMinutes, runtime) {
  if (!fileMinutes || !runtime) return false;
  return Math.abs(fileMinutes - runtime) <= Math.max(6, runtime * 0.06);
}

/**
 * Pick a match without asking when there is no real ambiguity. Returns
 * { choice, reason } or null when the user has to choose (e.g. "Dune" 1984 vs 2021):
 * - only:    exactly one candidate
 * - title:   the top candidate's title is unique among the candidates
 * - year:    the file name contains a year that picks exactly one same-titled candidate
 * - runtime: the file's running time matches exactly one same-titled candidate
 * Nothing is picked when the best candidate is a weak match for the file name.
 */
export function autoChoice(filePath, candidates, file = {}, { strict = false } = {}) {
  if (!candidates.length) return null;
  const minScore = strict ? MIN_AUTO_SCORE.strict : MIN_AUTO_SCORE.lenient;
  if (candidates[0].score != null && candidates[0].score < minScore) return null;
  if (candidates.length === 1) return { choice: candidates[0], reason: "only" };

  const top = normalize(candidates[0].name);
  let sameTitle = candidates.filter(c => normalize(c.name) === top);

  if (sameTitle.length === 1) return { choice: candidates[0], reason: "title" };

  const years = path.basename(filePath).match(/\b(19|20)\d{2}\b/g) || [];
  for (const year of years) {
    const byYear = sameTitle.filter(c => String(c.year) === year);
    if (byYear.length === 1) return { choice: byYear[0], reason: "year" };
    if (byYear.length > 1) sameTitle = byYear;
  }

  const byRuntime = sameTitle.filter(c => runtimeMatches(file.minutes, c.runtime));
  if (byRuntime.length === 1) return { choice: byRuntime[0], reason: "runtime" };

  return null;
}

/** True when filePath is inside one of the given folders. */
export function isUnder(filePath, roots) {
  return roots.some(root => filePath === root || filePath.startsWith(root + path.sep));
}
