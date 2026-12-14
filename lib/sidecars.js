// Files that travel with a video when it is moved or copied: its subtitles and
// (for movies) the folder's info.yaml.
import fs from "node:fs/promises";
import path from "node:path";
import { isVideo } from "./files.js";
import { NOT_STARTED, matchingFor } from "./matching.js";
import { formatInfoYaml, infoDate, mergeInfo, parseInfoDoc } from "./info-yaml.js";

export const SUBTITLE_EXTENSIONS = new Set("srt sub idx ass ssa vtt sup smi".split(" "));
const SUBS_FOLDER = /^(subs?|subtitles?)$/i;

export const isSubtitle = name => SUBTITLE_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase());

/* ---------- Subtitle names ---------- */

// ISO 639-2/B code, then other codes and names that mean the same language.
const LANGUAGES = [
  ["eng", "en", "english"],
  ["fre", "fra", "fr", "french", "francais", "français"],
  ["ger", "deu", "de", "german", "deutsch"],
  ["spa", "es", "spanish", "espanol", "español", "castellano"],
  ["por", "pt", "pob", "portuguese", "brazilian"],
  ["ita", "it", "italian", "italiano"],
  ["dut", "nld", "nl", "dutch", "nederlands"],
  ["swe", "sv", "swedish"],
  ["nor", "no", "nb", "nob", "norwegian"],
  ["dan", "da", "danish"],
  ["fin", "fi", "finnish"],
  ["ice", "isl", "is", "icelandic"],
  ["pol", "pl", "polish"],
  ["cze", "ces", "cs", "czech"],
  ["slo", "slk", "sk", "slovak"],
  ["slv", "sl", "slovenian", "slovene"],
  ["hun", "hu", "hungarian"],
  ["rum", "ron", "ro", "romanian"],
  ["bul", "bg", "bulgarian"],
  ["hrv", "hr", "croatian"],
  ["srp", "sr", "serbian"],
  ["bos", "bs", "bosnian"],
  ["mac", "mkd", "mk", "macedonian"],
  ["alb", "sqi", "sq", "albanian"],
  ["gre", "ell", "el", "greek"],
  ["tur", "tr", "turkish"],
  ["rus", "ru", "russian"],
  ["ukr", "uk", "ukrainian"],
  ["est", "et", "estonian"],
  ["lav", "lv", "latvian"],
  ["lit", "lt", "lithuanian"],
  ["ara", "ar", "arabic"],
  ["heb", "he", "hebrew"],
  ["per", "fas", "fa", "persian", "farsi"],
  ["hin", "hi", "hindi"],
  ["chi", "zho", "zh", "chinese", "zht", "chs", "cht", "mandarin", "cantonese"],
  ["jpn", "ja", "japanese"],
  ["kor", "ko", "korean"],
  ["tha", "th", "thai"],
  ["vie", "vi", "vietnamese"],
  ["ind", "id", "indonesian"],
  ["may", "msa", "ms", "malay"],
  ["cat", "ca", "catalan"]
];
/** The codes of the languages that are recognised in a file's name ("eng", "fre", …). */
export const LANGUAGE_CODES = LANGUAGES.map(([code]) => code);
/** Some languages have two three-letter codes: "fra" for "fre". */
export const isoCode = code => {
  const other = LANGUAGES.find(l => l[0] === code)?.[1];
  return other?.length === 3 ? other : code;
};

const NAMES = new Map(); // language name → code
const CODES = new Map(); // 2- or 3-letter code → code
for (const [code, ...others] of LANGUAGES) {
  CODES.set(code, code);
  for (const other of others) (other.length <= 3 ? CODES : NAMES).set(other, code);
}

/**
 * The language and flags in a subtitle's file name, as ".eng", ".eng.forced",
 * ".spa.sdh" or "" when nothing is recognised. Language names count anywhere
 * in the name; codes only at the end (before any forced/SDH flag), where they
 * can't be part of a title.
 */
export function subtitleTags(fileName) {
  const stem = path.basename(fileName, path.extname(fileName));
  const tokens = stem.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  let forced = false;
  let sdh = false;
  let language = null;

  // Flags and the trailing code.
  let end = tokens.length;
  while (end > 0) {
    const token = tokens[end - 1];
    if (/^forced$/i.test(token)) forced = true;
    else if (/^(sdh|cc)$/i.test(token) || token === "HI") sdh = true;
    else break;
    end -= 1;
  }
  if (end > 0) {
    const last = tokens[end - 1].toLowerCase();
    language = CODES.get(last) || NAMES.get(last) || null;
  }
  // A language name anywhere ("Latin American (Forced).spa", "Subtitle - English").
  for (let i = tokens.length - 1; i >= 0 && !language; i--) {
    language = NAMES.get(tokens[i].toLowerCase()) || null;
  }
  for (const token of tokens) {
    if (/^forced$/i.test(token)) forced = true;
    if (/^sdh$/i.test(token)) sdh = true;
  }

  return (language ? `.${language}` : "") + (forced ? ".forced" : "") + (sdh ? ".sdh" : "");
}

/* ---------- Finding a video's subtitles ---------- */

async function listDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Subtitle files anywhere under a Subs folder. */
async function subtitlesUnder(dir) {
  const out = [];
  for (const entry of await listDir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await subtitlesUnder(full)));
    else if (entry.isFile() && isSubtitle(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Whether the video's folder holds only this one video and is not one of the
 * input roots, so everything in it (other subtitles, info.yaml) belongs to it.
 */
export async function ownsFolder(videoPath, roots) {
  const dir = path.dirname(videoPath);
  if (roots.some(root => path.resolve(root) === dir)) return false;
  const videos = (await listDir(dir)).filter(e => e.isFile() && isVideo(e.name));
  return videos.length === 1;
}

/**
 * The subtitles to take along with a video renamed from `from` to `to`, as
 * [{ from, to }]. Files named after the video ("Movie.en.srt") keep whatever
 * follows its name. When the folder is the video's own, every other subtitle
 * in it or in a Subs folder comes too, named after the video plus the language
 * and flags read from its name. Clashing names get a number (".2.eng.srt");
 * .idx/.sub pairs keep matching names.
 */
export async function findSubtitles(from, to, { owned }) {
  const dir = path.dirname(from);
  const oldBase = path.basename(from, path.extname(from));
  const newDir = path.dirname(to);
  const newBase = path.basename(to, path.extname(to));

  const entries = await listDir(dir);
  const named = [];
  const others = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && isSubtitle(entry.name)) {
      if (entry.name.startsWith(`${oldBase}.`)) named.push(full);
      else if (owned) others.push(full);
    } else if (owned && entry.isDirectory() && SUBS_FOLDER.test(entry.name)) {
      others.push(...(await subtitlesUnder(full)));
    }
  }

  const out = [];
  const taken = new Set(); // target names (lower case) already used
  for (const file of named.sort()) {
    const name = newBase + path.basename(file).slice(oldBase.length);
    taken.add(name.toLowerCase());
    out.push({ from: file, to: path.join(newDir, name) });
  }

  // Files with the same stem (an .idx and its .sub) share one new stem.
  const groups = new Map();
  for (const file of others.sort()) {
    const key = file.slice(0, -path.extname(file).length);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  for (const files of groups.values()) {
    const tags = subtitleTags(files[0]);
    const exts = files.map(f => path.extname(f).toLowerCase());
    const free = stem => exts.every(ext => !taken.has((stem + ext).toLowerCase()));
    let stem = newBase + tags;
    for (let n = 2; !free(stem); n++) stem = `${newBase}.${n}${tags}`;
    for (const file of files) {
      const name = stem + path.extname(file).toLowerCase();
      taken.add(name.toLowerCase());
      out.push({ from: file, to: path.join(newDir, name) });
    }
  }
  return out;
}

/* ---------- info.yaml ---------- */

const orNull = value => (value == null || value === "" ? null : value);
const numberOrNull = value => (value !== null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : null);

/** A match score (0–1.4) as the percentage the UI shows: 0–100. */
export const matchPercent = score => (score == null || !Number.isFinite(Number(score)) ? null : Math.round(Math.min(Number(score), 1) * 100));

/**
 * Where a video first came from: its file name, and its parent folder (release
 * folders often name the title better), unless it sat directly in the input folder.
 */
export function originalFile(from, root) {
  const rel = root ? path.relative(root, from) : path.basename(from);
  const dir = path.dirname(rel);
  return { name: path.basename(from), folder: dir && dir !== "." ? path.basename(dir) : null };
}

/** A new info.yaml's values; `manual`: someone picked the match. */
function infoData({ movie, from, root, manual = false, percent = null, kidFriendly = null }) {
  return {
    name: orNull(movie.name),
    year: numberOrNull(movie.year),
    rating: orNull(movie.certification),
    ratings: movie.certifications || [],
    genres: movie.genres || [],
    imdb_id: orNull(movie.imdb),
    matching: {
      ...NOT_STARTED,
      ...matchingFor(manual ? "confirmed" : "auto"),
      auto_match_confidence: numberOrNull(percent),
      matched_on: infoDate()
    },
    the_movie_db: { id: numberOrNull(movie.id), name: orNull(movie.name), year: numberOrNull(movie.year) },
    ...(kidFriendly == null ? {} : { kid_friendly: { value: Boolean(kidFriendly), method: "auto" } }),
    original_file: originalFile(from, root)
  };
}

/** A new info.yaml's text. */
export function infoYaml(options) {
  return formatInfoYaml(infoData(options));
}

/**
 * The info.yaml to put next to the video at `to`, with `auto_match_confidence`
 * set to `percent`:
 * - the one already in the video's own folder, when it is about the same
 *   movie: { from, to, content } (moved/copied with the line updated), or
 *   { to, content, update: true } when it stays where it is;
 * - otherwise a new one: { to, content, created: true }.
 */
export async function planInfo({ movie, from, to, root, owned, manual, percent = null, kidFriendly = null }) {
  const target = path.join(path.dirname(to), "info.yaml");
  if (owned) {
    const source = path.join(path.dirname(from), "info.yaml");
    const text = await fs.readFile(source, "utf8").catch(() => null);
    if (text !== null) {
      // Kept (its original_file too), in the current layout, with the new match percentage.
      const { data, comments } = parseInfoDoc(text);
      const id = Number(data.the_movie_db?.id) || null;
      if (id === null || id === movie.id) {
        const content = formatInfoYaml(mergeInfo(data, { matching: { auto_match_confidence: numberOrNull(percent) } }), comments);
        if (source !== target) return { from: source, to: target, content };
        return content === text ? null : { to: target, content, update: true };
      }
      // About another title: a new one (written as the conflict setting says, like any
      // file already there), which keeps where the video first came from and records
      // the old match in previous_matches.
      if (source === target) {
        const fresh = infoData({ movie, from, root, manual, percent, kidFriendly });
        const { matching, previous_matches } = mergeInfo(data, { the_movie_db: fresh.the_movie_db });
        const content = formatInfoYaml({
          ...fresh,
          matching: { ...fresh.matching, matched_on: matching.matched_on },
          original_file: data.original_file ?? fresh.original_file,
          previous_matches
        });
        return { to: target, content };
      }
    }
  }
  return { content: infoYaml({ movie, from, root, manual, percent, kidFriendly }), to: target, created: true };
}
