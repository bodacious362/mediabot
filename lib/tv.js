// TV episodes: read the season/episode numbers and the show name from a path.
//
//   Breaking.Bad.S01E02.720p.mkv          S01E02 (also S01E02E03, S01E02-E03, S01E02-03)
//   Firefly 1x02 - The Train Job.avi      1x02   (also 1x02-1x03)
//   Show Season 1 Episode 2.mkv
//   Show/Season 01/02 - Title.mkv         season from the folder, episode from the name
//   Show/Specials/E03.mkv                 season 0
//
// The show name is the part of the file name before the episode number, and the
// show folder (the first parent that isn't "Season 1", "Disc 2", "TV Shows", …).
import path from "node:path";
import { baseName, isStructureRoot, normalizePunctuation, reduceMovieNamePermutations, stripReleaseInfo } from "./release-info.js";
import { nameSimilarity } from "./similarity.js";

const NOT_ALNUM_BEFORE = "(?<![a-z0-9])";

// S01E02, with more episodes as E03 / -E03 / -03 right after it.
const SXXEXX = new RegExp(`${NOT_ALNUM_BEFORE}s(\\d{1,2})[ ._-]?e(\\d{1,3})(?![0-9])`, "i");
const MORE_SXXEXX = /^(?:-?e|-|[ ._]*-[ ._]*e)(\d{1,3})(?![0-9p])/i;

// 1x02, with more episodes as -03 / -1x03 right after it.
const NXNN = new RegExp(`${NOT_ALNUM_BEFORE}(\\d{1,2})x(\\d{2,3})(?![0-9p])`, "i");
const MORE_NXNN = /^(?:-|[ ._]*-[ ._]*\d{1,2}x)(\d{2,3})(?![0-9p])/i;

const LONG_FORM = new RegExp(
  `${NOT_ALNUM_BEFORE}(?:season|series|staffel|saison|temporada)[ ._-]*(\\d{1,2})[ ._-]*(?:episode|ep|folge|episodio)[ ._-]*(\\d{1,3})(?![0-9])`,
  "i"
);

// A season anywhere in a folder name: "Season 2", "Show Season 02 (2009)", "Show.S02.1080p".
const SEASON_IN_NAME = new RegExp(
  `${NOT_ALNUM_BEFORE}(?:(?:season|series|staffel|saison|temporada|stagione|seizoen)[ ._-]*(\\d{1,3})|s(\\d{1,2}))(?![0-9a-z])`,
  "i"
);
// "Season 1-13", "Season 1,2,3", "S01-S08": several seasons, so no one season.
const MORE_SEASONS = /^\s*(?:[-–,&+]|to|and)\s*(?:s|season\s*)?\d/i;
const SPECIALS_FOLDER = /^(?:specials?|extras? episodes?)$/i;
const DISC_FOLDER = /^(?:dis[ck]|cd|dvd|vol(?:ume)?)[ ._-]*\d+$/i;
// Folders of bonus material inside a show ("Scrubs/Featurettes/Season 1").
const EXTRAS_FOLDER = /^(?:featurettes?|extras?|bonus(?: features)?|behind.the.scenes|deleted.scenes|interviews|trailers?|samples?)$/i;

// Episode number in a file that sits in a season folder: "E02", "Episode 2", "Ep. 2", or a leading "02 - ".
const EPISODE_ONLY = new RegExp(`${NOT_ALNUM_BEFORE}(?:e|ep|episode|episod|folge|part)[ ._-]*(\\d{1,3})(?![0-9a-z])`, "i");
const LEADING_NUMBER = /^(\d{1,3})(?=$|[ ._-])/;

// Where a season/episode marker starts in a folder name ("Show.S01.1080p", "Show Season 2", "Show Complete").
const SEASON_MARK = new RegExp(
  `${NOT_ALNUM_BEFORE}(?:s\\d{1,2}(?:e\\d{1,3})?|season[ ._-]*\\d+|series[ ._-]*\\d+|complete)(?![a-z0-9])`,
  "i"
);

/** Episode numbers for "E02" plus any that follow: E03, -E05 (a range), -03; and the rest of the name. */
function collectEpisodes(first, rest, more) {
  const episodes = [first];
  let tail = rest;
  for (let match; (match = tail.match(more)); tail = tail.slice(match[0].length)) {
    const next = Number(match[1]);
    const last = episodes[episodes.length - 1];
    if (next <= last || next - last > 10) break; // not a continuation
    const isRange = match[0].includes("-");
    for (let n = isRange ? last + 1 : next; n <= next; n++) episodes.push(n);
  }
  return { episodes, suffix: tail };
}

/** The one season a folder name stands for ("Season 2" → 2, "Specials" → 0), or null. */
export function seasonOfFolderName(name) {
  if (SPECIALS_FOLDER.test(name)) return 0;
  const match = name.match(SEASON_IN_NAME);
  if (!match || MORE_SEASONS.test(name.slice(match.index + match[0].length))) return null;
  return Number(match[1] ?? match[2]);
}

/** Season of the file's folder, looking past "Disc 1" folders. */
function folderSeason(filePath) {
  let folder = path.dirname(filePath);
  for (let i = 0; i < 2; i++, folder = path.dirname(folder)) {
    const name = path.basename(folder);
    const season = seasonOfFolderName(name);
    if (season !== null) return season;
    if (!DISC_FOLDER.test(name)) return null;
  }
  return null;
}

/**
 * Season and episode numbers of a file, or null when the name has none.
 * Returns { season, episodes: [2, 3], prefix, suffix } where prefix is the file
 * name before the episode marker (usually the show name) and suffix the part
 * after it (often the episode title and release info).
 *
 * `season` is used for files that only have an episode number when their
 * folder name has no season, e.g. the season the file's neighbours are in.
 */
export function parseEpisode(filePath, { season: knownSeason = null } = {}) {
  const name = baseName(filePath);
  const before = match => name.slice(0, match.index);
  const after = match => name.slice(match.index + match[0].length);

  let match = name.match(SXXEXX);
  if (match) {
    const { episodes, suffix } = collectEpisodes(Number(match[2]), after(match), MORE_SXXEXX);
    return { season: Number(match[1]), episodes, prefix: before(match), suffix };
  }

  match = name.match(NXNN);
  if (match && !/^(?:19|20)\d\d$/.test(match[1] + match[2])) {
    const { episodes, suffix } = collectEpisodes(Number(match[2]), after(match), MORE_NXNN);
    return { season: Number(match[1]), episodes, prefix: before(match), suffix };
  }

  match = name.match(LONG_FORM);
  if (match) return { season: Number(match[1]), episodes: [Number(match[2])], prefix: before(match), suffix: after(match) };

  const season = folderSeason(filePath) ?? knownSeason;
  if (season !== null) {
    match = name.match(EPISODE_ONLY);
    if (match) return { season, episodes: [Number(match[1])], prefix: before(match), suffix: after(match) };
    match = name.match(LEADING_NUMBER);
    if (match) return { season, episodes: [Number(match[1])], prefix: "", suffix: after(match) };
  }

  return null;
}

/**
 * When the file name carries an episode title that belongs to a different
 * episode of the season than its number says (DVD vs. broadcast order, or a
 * typo), returns that other episode; otherwise null.
 * `list` is the season's episodes: [{ episode, name }]. `showName` is left out
 * of the comparison ("S01E01 Firefly Serenity - 2002" says "Serenity").
 */
export function conflictingTitle(parsed, list, { showName = "" } = {}) {
  if (parsed.episodes.length !== 1) return null;
  const norm = s => normalizePunctuation(String(s)).toLowerCase();
  let said = norm(stripReleaseInfo(parsed.suffix || "", true))
    .replace(/(?<![0-9])(?:19|20)\d{2}(?![0-9])/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const show = norm(showName);
  if (show && said.startsWith(show + " ")) said = said.slice(show.length + 1);
  if (said.replace(/\s/g, "").length < 4) return null;
  const numbered = list.find(e => e.episode === parsed.episodes[0]);
  const fits = e => (!e?.name ? 0 : norm(e.name) === said ? 1 : nameSimilarity(said, e.name));
  if (fits(numbered) >= 0.5) return null;
  let best = null;
  for (const e of list) {
    if (e !== numbered && fits(e) >= 0.8 && (!best || fits(e) > fits(best))) best = e;
  }
  return best ? { ...best, said } : null;
}

/** "S01E02", "S01E02-E03". */
export function episodeCode({ season, episodes }) {
  const pad = n => String(n).padStart(2, "0");
  const first = `S${pad(season)}E${pad(episodes[0])}`;
  return episodes.length > 1 ? `${first}-E${pad(episodes[episodes.length - 1])}` : first;
}

// A folder for one episode: "Show.S01E02.720p-GROUP", "E03".
const EPISODE_FOLDER = /^(?:e|ep|episode)[ ._-]*\d{1,3}$/i;
const isEpisodeFolder = name => SXXEXX.test(name) || NXNN.test(name) || EPISODE_FOLDER.test(name);

const isSeasonLevel = name =>
  seasonOfFolderName(name) !== null || isEpisodeFolder(name) || DISC_FOLDER.test(name) || EXTRAS_FOLDER.test(name);

/**
 * The folder holding one show: the first parent that isn't a season, disc or
 * episode or extras folder ("Breaking Bad" for Breaking Bad/Season 1/x.mkv).
 * A folder naming several seasons ("Suits/Complete Season's 1 & 2") counts as
 * part of the show when it sits inside another folder. When all that leads
 * straight to a library folder ("TV/Show.S01.1080p/x.mkv"), the outermost of
 * those folders. Null for files directly in a library folder: those can be any show.
 */
export function guessShowFolder(filePath, roots = []) {
  let folder = path.dirname(filePath);
  let fallback = null;
  for (let i = 0; i < 5; i++, folder = path.dirname(folder)) {
    if (isStructureRoot(folder, roots)) return fallback;
    const name = path.basename(folder);
    const insideShow = !isStructureRoot(path.dirname(folder), roots);
    if (!isSeasonLevel(name) && !(insideShow && SEASON_MARK.test(name))) return folder;
    fallback = folder; // the outermost one: "Poldark Season 1" for Poldark Season 1/Poldark.S01/Poldark.S01E01/x.mkv
  }
  return fallback;
}

/** A name with everything from the season marker on removed ("Show.S01.1080p" → "Show."). */
function beforeSeasonMark(name) {
  const match = name.match(SEASON_MARK);
  return match ? name.slice(0, match.index) : name;
}

/**
 * The names a show is guessed from, best first: the file name before the
 * episode number, then the show folder.
 */
export function showNames(filePath, roots = []) {
  const names = [];
  const episode = parseEpisode(filePath);
  if (episode?.prefix && normalizePunctuation(episode.prefix)) names.push(episode.prefix);
  const folder = guessShowFolder(filePath, roots);
  if (folder) {
    const name = beforeSeasonMark(path.basename(folder));
    if (normalizePunctuation(name)) names.push(name);
  }
  // "The Office (US)" is "The Office" on TheMovieDB: search for both.
  for (const name of [...names]) {
    const bare = name.replace(/[ ._-]*[([]?\b(?:US|UK|GB|AU|NZ|CA)\b[)\]]?[ ._-]*$/, "");
    if (bare !== name && normalizePunctuation(bare)) names.push(bare);
  }
  return reduceMovieNamePermutations(names);
}

/**
 * The names to search for a show from many of its files: the most common
 * guesses first, so one odd file name doesn't decide the show.
 */
export function showNamesForFiles(files, roots = []) {
  const counts = new Map(); // normalized name -> { name, count }
  for (const file of files.slice(0, 300)) {
    for (const name of new Set(showNames(file, roots))) {
      const key = normalizePunctuation(name).toLowerCase();
      if (!key) continue;
      const known = counts.get(key) || { name, count: 0 };
      known.count += 1;
      counts.set(key, known);
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 4)
    .map(it => it.name);
}
