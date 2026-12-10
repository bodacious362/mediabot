// Format expressions for destination paths, a subset of FileBot's syntax:
//
//   {n} ({y})/{n} ({y}){ext}        literal text with {expressions}
//   {plex}                          Movies/Name (Year)/Name (Year)
//   {' [' + imdbid + ']'}           strings and bindings joined with +
//   {n}/Season {s00}/{n} - {s00e00} - {t}   TV episodes
//
// As in FileBot, an expression that uses a missing value (no IMDb id, no
// collection, …) produces nothing, and the original extension is appended when
// the format doesn't use {ext}. {ext} is the extension without a dot ("mkv");
// at the very end of the format the dot is added if missing.
import path from "node:path";

const describe = {
  n: "movie title or show name",
  y: "year (TV: year of the first episode)",
  ny: "Title (Year)",
  primaryTitle: "original title",
  id: "TheMovieDB id",
  tmdbid: "TheMovieDB id",
  imdbid: "IMDb id (tt0123456)",
  collection: "collection name",
  genre: "first genre",
  genres: "all genres, comma separated",
  certification: "US certification (PG-13, R, TV-14, …)",
  s: "season number (TV)",
  s00: "season number, 2 digits (TV)",
  e: "episode number (TV)",
  e00: "episode number, 2 digits (TV)",
  s00e00: "S01E02, S01E02-E03 (TV)",
  sxe: "1x02, 1x02-1x03 (TV)",
  t: "episode title (TV)",
  airdate: "episode air date, 2008-01-20 (TV)",
  ext: "file extension",
  fn: "original file name without extension",
  vf: "video format (2160p, 1080p, 720p, …)",
  hd: "UHD, HD or SD",
  vc: "video codec (x264, x265, …)",
  ac: "audio codec (AAC, AC3, DTS, …)",
  channels: "audio channels (2.0, 5.1, …)",
  plex: "Movies/Title (Year)/Title (Year), or TV Shows/Show (Year)/Season 01/Show (Year) - S01E02 - Title",
  jellyfin: "Movies/Title (Year) [tmdbid-123]/Title (Year), or Shows/Show (Year) [tmdbid-123]/Season 01/…",
  kodi: "same as plex",
  emby: "same as jellyfin"
};

export const BINDINGS = Object.freeze(describe);

/* ---------- Parsing ---------- */

/** Split a format into literal text and expressions; each expression is a list of terms. */
export function parseFormat(format) {
  const parts = [];
  let i = 0;
  while (i < format.length) {
    const open = format.indexOf("{", i);
    if (open < 0) {
      parts.push({ text: format.slice(i) });
      break;
    }
    if (open > i) parts.push({ text: format.slice(i, open) });
    const { terms, end } = parseExpression(format, open + 1);
    parts.push({ terms, source: format.slice(open, end + 1) });
    i = end + 1;
  }
  return parts;
}

function parseExpression(format, start) {
  const terms = [];
  let i = start;
  let expectTerm = true;
  const fail = message => {
    throw new Error(`Format error at position ${i + 1}: ${message}`);
  };

  while (i < format.length) {
    const c = format[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "}") {
      if (expectTerm) fail(terms.length ? "expected a value after +" : "empty {}");
      return { terms, end: i };
    } else if (!expectTerm) {
      if (c !== "+") fail(`expected + or } but found "${c}"`);
      expectTerm = true;
      i++;
    } else if (c === "'" || c === '"') {
      let value = "";
      let j = i + 1;
      for (; j < format.length && format[j] !== c; j++) {
        if (format[j] === "\\" && j + 1 < format.length) j++;
        value += format[j];
      }
      if (j >= format.length) fail("unterminated string");
      terms.push({ literal: value });
      i = j + 1;
      expectTerm = false;
    } else {
      const name = format.slice(i).match(/^[A-Za-z_]\w*/)?.[0];
      if (!name) fail(`unexpected "${c}"`);
      if (!(name in BINDINGS)) {
        throw new Error(`Unknown binding {${name}}. Available: ${Object.keys(BINDINGS).join(", ")}`);
      }
      terms.push({ binding: name });
      i += name.length;
      expectTerm = false;
    }
  }
  i = start - 1;
  fail("missing }");
}

// Bindings that tell one episode of a show from another.
const EPISODE_BINDINGS = new Set(["e", "e00", "s00e00", "sxe", "t", "airdate", "fn", "plex", "kodi", "jellyfin", "emby"]);

/**
 * Throws a readable error if the format can't be used. For TV the format has to
 * name each episode differently, or every episode would get the same name.
 */
export function validateFormat(format, { tv = false } = {}) {
  const parts = parseFormat(format);
  if (tv && !parts.some(p => p.terms?.some(t => EPISODE_BINDINGS.has(t.binding)))) {
    throw new Error(
      "For TV shows the format needs an episode number, e.g. {plex} or {n} ({y})/Season {s00}/{n} - {s00e00} - {t}"
    );
  }
}

/* ---------- Values ---------- */

const ILLEGAL = /[\\/:*?"<>|\r\n]|\p{Cc}/gu;

/** Make one path segment safe (FileBot's validateFileName). */
export function validateFileName(name) {
  return String(name)
    .replace(ILLEGAL, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?<=[^.])\.+$/, "")
    .trim();
}

/** "Title: Sub" → "Title - Sub", "10:30" → "10.30" (FileBot's naming standard). */
function replaceColon(s) {
  return s.replace(/(?<=\d):(?=\d)/g, ".").replace(/\s*:\s*/g, " - ");
}

const nameWithYear = m => (m.year ? `${m.name} (${m.year})` : m.name);

function standardPath(...segments) {
  return segments
    .filter(Boolean)
    .map(s => validateFileName(replaceColon(s).replace(/[\\/]/g, " ").replace(/[!?.]+$/, "")))
    .filter(Boolean)
    .join("/");
}

function videoFormat({ width, height }) {
  if (!width && !height) return null;
  const w = width || 0;
  const h = height || 0;
  if (w >= 3200 || h >= 1800) return "2160p";
  if (w >= 1800 || h >= 1000) return "1080p";
  if (w >= 1200 || h >= 700) return "720p";
  if (h >= 560) return "576p";
  if (h >= 460) return "480p";
  return `${h}p`;
}

const VIDEO_CODECS = { h264: "x264", hevc: "x265", h265: "x265", mpeg4: "XviD", av1: "AV1", vp9: "VP9", mpeg2video: "MPEG-2" };
const AUDIO_CODECS = { aac: "AAC", ac3: "AC3", eac3: "EAC3", dts: "DTS", truehd: "TrueHD", mp3: "MP3", flac: "FLAC", opus: "Opus", vorbis: "Vorbis" };
const CHANNELS = { 1: "1.0", 2: "2.0", 3: "2.1", 6: "5.1", 7: "6.1", 8: "7.1" };

const pad2 = n => String(n).padStart(2, "0");

/** "Pilot (1)" + "Pilot (2)" → "Pilot"; different titles are joined with " & ". */
function episodeTitle(titles) {
  const named = titles.filter(Boolean);
  if (!named.length) return null;
  const base = named.map(t => t.replace(/\s*(?:\((?:\d+|part \d+)\)|,? part \d+)$/i, "").trim());
  if (named.length > 1 && new Set(base).size === 1 && base[0]) return base[0];
  return [...new Set(named)].join(" & ");
}

/** Values only TV episodes have. `episode` is { season, episodes: [2, 3], titles, airdate }. */
function episodeBindings(show, episode) {
  if (!episode) {
    return { s: null, s00: null, e: null, e00: null, s00e00: null, sxe: null, t: null, airdate: null };
  }
  const { season, episodes } = episode;
  const first = episodes[0];
  const last = episodes[episodes.length - 1];
  const multi = episodes.length > 1;
  const s00e00 = `S${pad2(season)}E${pad2(first)}` + (multi ? `-E${pad2(last)}` : "");
  const t = episodeTitle(episode.titles || []);
  const ny = nameWithYear(show);
  const seasonFolder = season === 0 ? "Specials" : `Season ${pad2(season)}`;
  const fileName = `${ny} - ${s00e00}${t ? ` - ${t}` : ""}`;
  return {
    s: season,
    s00: pad2(season),
    e: multi ? `${first}-${last}` : first,
    e00: multi ? `${pad2(first)}-${pad2(last)}` : pad2(first),
    s00e00,
    sxe: `${season}x${pad2(first)}` + (multi ? `-${season}x${pad2(last)}` : ""),
    t,
    airdate: episode.airdate || null,
    plex: { path: standardPath("TV Shows", ny, seasonFolder, fileName) },
    kodi: { path: standardPath("TV Shows", ny, seasonFolder, fileName) },
    jellyfin: { path: standardPath("Shows", `${ny} [tmdbid-${show.id}]`, seasonFolder, fileName) },
    emby: { path: standardPath("Shows", `${ny} [tmdbid-${show.id}]`, seasonFolder, fileName) }
  };
}

/**
 * Values for one file. `movie` is a TheMovieDB movie or TV show (at least id,
 * name, year); `file` is the ffprobe info from lib/mediainfo.js; `episode` is
 * given for TV episodes.
 */
export function bindingsFor(filePath, movie, file = {}, episode = null) {
  const rawExt = path.extname(filePath);
  const ext = rawExt.slice(1).toLowerCase();
  const vf = videoFormat(file);
  return {
    n: movie.name,
    y: movie.year,
    ny: nameWithYear(movie),
    primaryTitle: movie.originalTitle || movie.name,
    id: movie.id,
    tmdbid: movie.id,
    imdbid: movie.imdb,
    collection: movie.collection,
    genre: movie.genres?.[0],
    genres: movie.genres?.length ? movie.genres.join(", ") : null,
    certification: movie.certification,
    ext,
    fn: path.basename(filePath, rawExt),
    vf,
    hd: vf ? (vf === "2160p" ? "UHD" : ["1080p", "720p"].includes(vf) ? "HD" : "SD") : null,
    vc: file.vcodec ? VIDEO_CODECS[file.vcodec] || file.vcodec.toUpperCase() : null,
    ac: file.acodec ? AUDIO_CODECS[file.acodec] || file.acodec.toUpperCase() : null,
    channels: file.channels ? CHANNELS[file.channels] || `${file.channels}ch` : null,
    // Whole-path bindings keep their "/" separators.
    plex: { path: standardPath("Movies", nameWithYear(movie), nameWithYear(movie)) },
    kodi: { path: standardPath("Movies", nameWithYear(movie), nameWithYear(movie)) },
    jellyfin: { path: standardPath("Movies", `${nameWithYear(movie)} [tmdbid-${movie.id}]`, nameWithYear(movie)) },
    emby: { path: standardPath("Movies", `${nameWithYear(movie)} [tmdbid-${movie.id}]`, nameWithYear(movie)) },
    ...episodeBindings(movie, episode)
  };
}

const PATH_MARK = "\u0000"; // stands in for "/" coming from path bindings until segments are cleaned

function evaluate(terms, values) {
  let out = "";
  for (const term of terms) {
    if ("literal" in term) {
      out += term.literal;
      continue;
    }
    const value = values[term.binding];
    if (value === null || value === undefined || value === "") return ""; // missing value: drop the expression
    if (typeof value === "object" && "path" in value) out += value.path.replaceAll("/", PATH_MARK);
    else out += String(value).replace(/[\\/]/g, " ");
  }
  return out;
}

/**
 * Destination path for a file. Relative results go under `output`, or next to
 * the original file when there is no output folder.
 */
export function formatPath(format, filePath, movie, file, output, episode = null) {
  const parts = parseFormat(format);
  const values = bindingsFor(filePath, movie, file, episode);
  let usesExt = false;
  let text = "";
  for (const [index, part] of parts.entries()) {
    if (part.text !== undefined) {
      text += part.text;
    } else {
      if (part.terms.some(t => t.binding === "ext")) usesExt = true;
      const value = evaluate(part.terms, values);
      // A trailing bare {ext} is the extension: "{n}{ext}" and "{n}.{ext}" both give "Name.mkv".
      const trailingExt = index === parts.length - 1 && part.terms.length === 1 && part.terms[0].binding === "ext";
      text += trailingExt && value && !text.endsWith(".") ? `.${value}` : value;
    }
  }

  const absolute = text.startsWith("/");
  const segments = text
    .replaceAll("\\", "/")
    .split(/[/\u0000]/)
    .map(validateFileName)
    .filter(Boolean);
  if (!segments.length) throw new Error(`Format produced an empty name for ${filePath}`);

  let relative = segments.join("/");
  if (!usesExt && values.ext) relative += `.${values.ext}`;

  if (absolute) return "/" + relative;
  return path.join(output || path.dirname(filePath), relative);
}
