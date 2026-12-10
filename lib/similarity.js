// Similarity metrics used to rank TheMovieDB results against the guessed name.
// Ported from openFileBot's MediaDetection.getMovieMatchMetric(): the average of
// q-gram name similarity, exact-title equality, year agreement (double weight),
// and two common-word-sequence measures.
import { normalizePunctuation, removeTrailingBrackets } from "./release-info.js";

/** Fold case and accents, like a primary-strength collator. */
const fold = s => String(s).normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();

function countTokens(tokens) {
  const counts = new Map();
  for (const t of tokens) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

/** SimMetrics QGramsDistance: 1 - L1 distance of token counts / total tokens. */
function qgramsDistance(tokens1, tokens2) {
  const total = tokens1.length + tokens2.length;
  if (!total) return 0;
  const a = countTokens(tokens1);
  const b = countTokens(tokens2);
  let difference = 0;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    difference += Math.abs((a.get(key) || 0) - (b.get(key) || 0));
  }
  return (total - difference) / total;
}

const qgram3 = s => {
  const tokens = [];
  for (let i = 0; i + 3 <= s.length; i++) tokens.push(s.slice(i, i + 3));
  return tokens;
};

/** Q-gram similarity of the names, ignoring case, accents and punctuation. */
export function nameSimilarity(a, b) {
  const norm = s => normalizePunctuation(fold(s)).toLowerCase();
  return qgramsDistance(qgram3(norm(a)), qgram3(norm(b)));
}

function stringEquals(a, b) {
  const s1 = removeTrailingBrackets(a).trim().toLowerCase();
  const s2 = removeTrailingBrackets(b).trim().toLowerCase();
  return s1 && s2 && s1 === s2 ? 1 : 0;
}

/** Years agree (y and y+1 both count, for late releases); weighted double. */
function yearSimilarity(a, b) {
  const years = s =>
    (String(s).match(/\b\d{4}\b/g) || []).flatMap(y => [String(Number(y)), String(Number(y) + 1)]);
  return qgramsDistance(years(a), years(b)) * 2;
}

/** Longest common run of words (case/accent-insensitive). */
function firstCommonSequence(seq1, seq2, maxStart, returnFirst) {
  let best = null;
  for (let i = 0; i < seq1.length && i <= maxStart; i++) {
    for (let j = 0; j < seq2.length && j <= maxStart; j++) {
      let len = 0;
      while (i + len < seq1.length && j + len < seq2.length && fold(seq1[i + len]) === fold(seq2[j + len])) len++;
      if (len > (best ? best.length : 0)) {
        best = seq1.slice(i, i + len);
        if (returnFirst) return best;
      }
    }
  }
  return best;
}

function sequenceSimilarity(a, b, maxStart = 10, returnFirst = false) {
  const s1 = normalizePunctuation(a).trim().toLowerCase();
  const s2 = normalizePunctuation(b).trim().toLowerCase();
  if (!s1 || !s2) return 0;
  const match = firstCommonSequence(s1.split(/\s+/), s2.split(/\s+/), maxStart, returnFirst);
  if (!match?.length) return 0;
  return match.join(" ").length / Math.min(s1.length, s2.length);
}

/** "Name (Year)", as FileBot writes movies when comparing them. */
export const movieLabel = (name, year) => (year ? `${name} (${String(year).padStart(4, "0")})` : name);

/** How well a query ("the matrix 1999") matches a movie label ("The Matrix (1999)"). */
export function movieSimilarity(query, label) {
  return (
    (nameSimilarity(query, label) +
      stringEquals(query, label) +
      yearSimilarity(query, label) +
      sequenceSimilarity(query, label) +
      sequenceSimilarity(query, label, 0, true)) /
    5
  );
}

/**
 * Score a movie against several guesses: for each guess, the best match among
 * the movie's names (title and aliases, each with the year); then the average.
 */
export function scoreMovie(movie, guesses) {
  if (!guesses.length) return 0;
  const labels = [movie.name, ...(movie.aliases || [])].filter(Boolean).map(n => movieLabel(n, movie.year));
  let sum = 0;
  for (const guess of guesses) {
    sum += Math.max(0, ...labels.map(label => movieSimilarity(guess, label)));
  }
  return sum / guesses.length;
}
