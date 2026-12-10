// "Best guess" a movie from its file path and fetch the closest TheMovieDB
// matches. A port of openFileBot's MediaDetection.detectMovie():
//
//  1. IMDb ids in the path or in .nfo files next to the file are looked up directly.
//  2. Guesses come from the file name and the first meaningful parent folder,
//     reduced to "Name Year" where a year is found.
//  3. Each guess is cleaned of release info (source, codec, group, junk) both
//     strictly and leniently, and every distinct query is searched on TheMovieDB,
//     with the year as a filter when there is one.
//  4. If nothing is found, the queries are retried without the year and with
//     "AKA" titles split apart.
//  5. All results are ranked by similarity to the cleaned guesses.
import fs from "node:fs/promises";
import path from "node:path";
import {
  baseName,
  guessMovieFolder,
  normalizePunctuation,
  reduceMovieNamePermutations,
  stripBlacklistedTerms,
  stripReleaseInfo
} from "./release-info.js";
import { movieLabel, movieSimilarity, scoreMovie } from "./similarity.js";
import { showNames } from "./tv.js";

// How each kind of title is guessed and looked up.
const KINDS = {
  movie: {
    names: (filePath, roots) => {
      const names = [baseName(filePath)];
      const folder = guessMovieFolder(filePath, roots);
      if (folder) names.push(path.basename(folder));
      return reduceMovieNamePermutations(names);
    },
    search: (tmdb, title, options) => tmdb.searchMovie(title, options),
    find: (tmdb, imdbId, options) => tmdb.findByImdb(imdbId, options),
    details: (tmdb, id, options) => tmdb.movie(id, options)
  },
  tv: {
    names: (filePath, roots) => showNames(filePath, roots),
    search: (tmdb, title, options) => tmdb.searchTv(title, options),
    find: (tmdb, imdbId, options) => tmdb.findTvByImdb(imdbId, options),
    details: (tmdb, id, options) => tmdb.tvShow(id, options)
  }
};

const IMDB_ID = /\btt(\d{7,8})\b/g;

function grepImdbIds(text) {
  return [...new Set([...String(text).matchAll(IMDB_ID)].map(m => `tt${m[1]}`))];
}

/** IMDb ids in .nfo files beside the movie (small files only). */
async function imdbIdsFromNfo(filePath) {
  const dir = path.dirname(filePath);
  const ids = [];
  try {
    for (const name of await fs.readdir(dir)) {
      if (!name.toLowerCase().endsWith(".nfo")) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file);
      if (stat.size > 1024 * 1024) continue;
      ids.push(...grepImdbIds(await fs.readFile(file, "latin1")));
    }
  } catch {
    // unreadable folder: no hints
  }
  return ids;
}

const queryKey = s => normalizePunctuation(s).toLowerCase();

/**
 * Distinct search queries for the guesses: release info stripped strictly and
 * leniently, junk-only terms dropped, deduplicated ignoring case/punctuation.
 */
export function querySet(terms) {
  const stripped = [...new Set([...stripReleaseInfo(terms, true), ...stripReleaseInfo(terms, false)])];
  const unique = new Map();
  for (const term of stripBlacklistedTerms(stripped)) {
    const key = queryKey(term);
    if (key && !unique.has(key)) unique.set(key, key);
  }
  if (!unique.size) {
    // Everything was stripped (e.g. "300", "2012"): fall back to the bare names.
    for (const term of terms) {
      const key = queryKey(term);
      if (key && !unique.has(key)) unique.set(key, key);
    }
  }
  return [...unique.values()];
}

/** Split "name 1999" into a title and year filter, like FileBot's TMDb client. */
export function splitYear(query) {
  const match = query.trim().match(/^(.+)\b[(]?((?:19|20)\d{2})[)]?$/);
  if (match && match[1].trim()) return { title: match[1].trim(), year: Number(match[2]) };
  return { title: query.trim(), year: null };
}

/** The guesses used for a file: what to search for and what to rank against. */
export function guessTerms(filePath, { roots = [], kind = "movie" } = {}) {
  const terms = KINDS[kind].names(filePath, roots);
  const queries = terms.length ? querySet(terms) : [];
  return { terms, queries };
}

async function searchAll(tmdb, queries, { language, signal, kind = "movie" }) {
  const scored = new Map(); // id -> { movie, score }
  const lists = await Promise.all(
    queries.map(async query => {
      const { title, year } = splitYear(query);
      // Very short titles only make sense with a year.
      if (title.length < 3 && !(title.length >= 1 && year)) return [];
      const results = await KINDS[kind].search(tmdb, title, { year, language, signal });
      return results.map(movie => ({ movie, score: movieSimilarity(query, movieLabel(movie.name, movie.year)) }));
    })
  );
  for (const list of lists) {
    for (const { movie, score } of list) {
      const known = scored.get(movie.id);
      if (!known || score > known.score) scored.set(movie.id, { movie, score });
    }
  }
  return [...scored.values()].sort((a, b) => b.score - a.score).map(it => it.movie);
}

/**
 * Detect the movie for a file. Returns { guess, queries, candidates } where
 * candidates are TheMovieDB movies, best match first, each with a `score`
 * (0–1.4; above ~0.8 is a strong match).
 */
export async function detectMovie(filePath, { tmdb, language, roots = [], signal, kind = "movie", names = null } = {}) {
  // `names` replaces the names guessed from the path (e.g. those of a whole folder of episodes).
  const { terms, queries } = names
    ? { terms: reduceMovieNamePermutations(names), queries: querySet(reduceMovieNamePermutations(names)) }
    : guessTerms(filePath, { roots, kind });
  const options = [];

  // 1. Exact ids from the path or .nfo files.
  const imdbIds = [...new Set([...grepImdbIds(filePath), ...(await imdbIdsFromNfo(filePath))])];
  for (const id of imdbIds) {
    options.push(...(await KINDS[kind].find(tmdb, id, { language, signal })).map(m => ({ ...m, viaImdb: id })));
  }

  // 2–3. Search by name.
  let results = await searchAll(tmdb, queries, { language, signal, kind });

  // 4. Last resort: drop the year (release vs. DVD year mismatches) and split AKA titles.
  if (!results.length) {
    const retry = [];
    for (const term of terms) {
      if (/(?:19|20)\d{2}/.test(term) || /\bAKA\b/i.test(term)) {
        for (const part of term.replace(/(?:19|20)\d{2}/g, "").split(/\bAKA\b/i)) {
          if (part.trim()) retry.push(part.trim());
        }
      }
    }
    const lastResort = querySet(retry).filter(q => !queries.includes(q));
    if (lastResort.length) results = await searchAll(tmdb, lastResort, { language, signal, kind });
  }

  options.push(...results);

  // 5. Rank everything against the cleaned guesses.
  const paragon = paragonFor(terms, queries);
  const seen = new Set();
  const candidates = options
    .filter(m => !seen.has(m.id) && seen.add(m.id))
    .map(m => ({ ...m, score: Math.round(scoreMovie(m, paragon) * 1000) / 1000 + (m.viaImdb ? 1 : 0) }))
    .sort((a, b) => b.score - a.score || b.popularity - a.popularity);

  return { guess: paragon[0] || null, queries, candidates };
}

/** The cleaned guesses that candidates are ranked against. */
function paragonFor(terms, queries) {
  return [
    ...new Map([...stripReleaseInfo(terms, true), ...stripReleaseInfo(terms, false), ...queries].map(t => [t.toLowerCase(), t])).values()
  ];
}

/**
 * How well a movie matches a file's name, scored as detectMovie scores its
 * candidates (without the bonus for an IMDb id found in the file's name/.nfo).
 */
export function matchScore(filePath, movie, { roots = [], kind = "movie" } = {}) {
  const { terms, queries } = guessTerms(filePath, { roots, kind });
  return Math.round(scoreMovie(movie, paragonFor(terms, queries)) * 1000) / 1000;
}

/** Detect the TV show for an episode file (same result shape as detectMovie). */
export function detectShow(filePath, options = {}) {
  return detectMovie(filePath, { ...options, kind: "tv" });
}

/**
 * Add runtime, IMDb id, aliases, … to the candidates that matter for choosing:
 * the top few, plus every candidate sharing the top title (e.g. "Dune" 1984 / 2021).
 */
export async function enrichCandidates(candidates, { tmdb, language, signal, top = 6, kind = "movie" } = {}) {
  if (!candidates.length) return candidates;
  const norm = s => normalizePunctuation(String(s).normalize("NFKD").replace(/\p{M}+/gu, "")).toLowerCase();
  const topTitle = norm(candidates[0].name);
  return Promise.all(
    candidates.map(async (c, i) => {
      if (i >= top && norm(c.name) !== topTitle) return c;
      try {
        const details = await KINDS[kind].details(tmdb, c.id, { language, signal });
        return { ...c, ...details, aliases: details.aliases.length ? details.aliases : c.aliases, score: c.score };
      } catch (error) {
        if (error.name === "AbortError") throw error;
        return c;
      }
    })
  );
}
