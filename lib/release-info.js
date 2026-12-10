// Release-name cleaning: turns "The.Matrix.1999.1080p.BluRay.x264-GROUP" into
// "The Matrix 1999". A JavaScript port of the movie-name logic in openFileBot's
// ReleaseInfo / MediaDetection (https://github.com/masterxq/openfilebot, GPLv3);
// lib/data/release-groups.txt and lib/data/query-blacklist.txt come from there.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");

/* ---------- Java regex → JavaScript ---------- */

// Java's \p{Alnum} etc. are ASCII-only by default.
const POSIX = {
  Alnum: "a-zA-Z0-9",
  Alpha: "a-zA-Z",
  Digit: "0-9",
  XDigit: "0-9a-fA-F",
  Punct: "!-\\/:-@\\[-`{-~",
  Space: "\\s"
};

/** Translate the Java-only parts of a pattern (POSIX classes) to JavaScript. */
function toJs(source) {
  let out = "";
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      const m = source.slice(i).match(/^\\([pP])\{(\w+)\}/);
      if (m && POSIX[m[2]]) {
        const body = POSIX[m[2]];
        out += inClass ? body : `[${m[1] === "P" ? "^" : ""}${body}]`;
        i += m[0].length - 1;
      } else {
        out += source.slice(i, i + 2);
        i++;
      }
      continue;
    }
    if (c === "[" && !inClass) inClass = true;
    else if (c === "]" && inClass) inClass = false;
    out += c;
  }
  return out;
}

const or = parts => parts.join("|");
const quote = s => s.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
const NOT_ALNUM_BEFORE = "(?<![a-zA-Z0-9])";
const NOT_ALNUM_AFTER = "(?![a-zA-Z0-9])";

/** Like Java's compileWordPattern: case-insensitive, bounded by non-alphanumerics. */
const wordPattern = source => new RegExp(`${NOT_ALNUM_BEFORE}(?:${source})${NOT_ALNUM_AFTER}`, "giu");

/**
 * Compile a list of Java patterns. Node has no inline `(?-i:...)`, so entries
 * using it go into a second, case-sensitive pattern. Returns an array of RegExps.
 */
function compileList(lines, wrap, flags = "giu") {
  const insensitive = [];
  const sensitive = [];
  for (const line of lines) {
    if (line.includes("(?-i:")) sensitive.push(toJs(line.replaceAll("(?-i:", "(?:")));
    else insensitive.push(toJs(line));
  }
  const out = [];
  if (insensitive.length) out.push(new RegExp(wrap(or(insensitive)), flags));
  if (sensitive.length) out.push(new RegExp(wrap(or(sensitive)), flags.replace("i", "")));
  return out;
}

function readList(file) {
  return fs
    .readFileSync(path.join(DATA, file), "utf8")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

/* ---------- Pattern sources (openFileBot ReleaseInfo.properties) ---------- */

const VIDEO_SOURCE =
  "CAMRip|CAM|PDVD|TS|TELESYNC|PDVD|PTVD|PPVRip|Screener|SCR|SCREENER|DVDSCR|DVDSCREENER|BDSCR|R4|R5|R5LINE|R5.LINE|DVD|DVD5|DVD9|DVDRip|DVDR|TVRip|DSR|PDTV|SDTV|HDTV|HDTVRip|DVB|DVBRip|DTHRip|VODRip|VODR|BDRip|BRRip|BR.Rip|BluRay|Blu.Ray|BD|BDR|BD25|BD50|3D.BluRay|3DBluRay|3DBD|BR.Scr|BR.Screener|HDDVD|HDRip|WorkPrint|VHS|VCD|TELECINE|WEBRip|WEB.Rip|WEBDL|WEB.DL|WEBCap|WEB.Cap|ithd|iTunesHD|Laserdisc|AmazonHD|NetflixHD|NetflixUHD|VHSRip|LaserRip|URip|UnknownRip|MicroHD";

const VIDEO_TAGS =
  "(Extended.|Ultimate.)?(Director.?s|Collector.?s|Theatrical|Ultimate|Final|Extended|Rogue|Special|Despecialized|R.Rated).(Cut|Edition|Version)|Extended|Remastered|Recut|Uncut|Uncensored|Unrated|IMAX";

const VIDEO_S3D = "((H|HALF|F|FULL)[^a-zA-Z0-9]{0,2})?(SBS|TAB|OU)";

const VIDEO_FORMAT =
  "DivX[345]?|Xvid|AVC|(x|h)[.]?(264|265)|HEVC|3ivx|PGS|MP[E]?G[45]?|(Multi.)?(FLAC|AAC|AC3|MP3|MP4|DTS|DD|TrueHD)(.?(HD|P|[+]))?(.?(Atmos|HRA|HD|MA|ES|X))?(.?[1-9][.]?[01])?|[1-9]ch|FLAC|AAC|AC3|MP3|MP4|TrueHD|Atmos|[M0]?(720|1080)[pi]|(?<=[-])(720|1080|2D|3D)|10.?bit|(24|30|60)FPS|Hi10[P]?|[a-z]{2,3}.(2[.]0|5[.]1)|(19|20)[0-9]+(.)S[0-9]+(?!(.)?E[0-9]+)|(?<=\\d+)v[0-4]|CD\\d+";

const SUBTITLE_TAGS = ["forced", "HI", "SDH"];

/* ---------- Language tags ---------- */

const ISO_639_1 =
  "aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu".split(" ");

const ISO_639_2 =
  "alb ara arm bul caf cat ces chi cnt cze dan deu dut ell eng est fas fin fra fre ger gre heb hin hkg hrv hun hye ice ind isl ita jpn kor lav lit mac may mkd msa mxn nld nor per pob pol por quc ron rum rus slk slo slv spa sqi srp swe tha tur ukr vie zho zht".split(" ");

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

/** Language name ("English", "german") or code ("en", "deu") → TheMovieDB language code. */
export function languageCode(language) {
  const value = String(language || "").trim();
  if (!value) return "en";
  if (/^[a-z]{2}(-[A-Z]{2})?$/.test(value)) return value;
  const lower = value.toLowerCase();
  for (const code of ISO_639_1) {
    if (languageNames.of(code).toLowerCase() === lower) return code;
  }
  return "en";
}

const LANGUAGE_KEYS = [
  ...new Set([...ISO_639_1, ...ISO_639_2, ...ISO_639_1.map(code => languageNames.of(code)).filter(n => /^[A-Za-z ]+$/.test(n))])
].sort((a, b) => b.length - a.length); // longest first, so "eng" wins over "en"

/* ---------- Compiled patterns ---------- */

const releaseGroups = readList("release-groups.txt");
const queryBlacklist = readList("query-blacklist.txt");

const EMBEDDED_CHECKSUM = /[([]([0-9a-fA-F]{8})[\])]/gu;
const RESOLUTION = /(?<![a-zA-Z0-9])(\d{4}|[6-9]\d{2})x(\d{4}|[4-9]\d{2})(?![a-zA-Z0-9])/gu;

const videoSource = wordPattern(VIDEO_SOURCE);
const videoTags = wordPattern(VIDEO_TAGS);
const stereoscopic3d = wordPattern(VIDEO_S3D);
const videoFormatStrict = wordPattern(VIDEO_FORMAT);
const videoFormatLenient = new RegExp(VIDEO_FORMAT, "giu");

const languageTagStrict = new RegExp(`(?<=[-\\[{(])(?:${or(LANGUAGE_KEYS.map(quote))})(?=[-\\]})]|$)`, "giu");
// Non-strict: only ALL-CAPS tags such as FR or ENGLISH.
const languageTagLenient = new RegExp(
  `${NOT_ALNUM_BEFORE}(?:${or(LANGUAGE_KEYS.map(k => quote(k.toUpperCase())))})${NOT_ALNUM_AFTER}`,
  "gu"
);
// e.g. ".en.srt" or ".en.forced.srt"
const subtitleLanguageTag = new RegExp(
  `(?<=[._-])(?:${or(LANGUAGE_KEYS.map(quote))})(?=([._-](?:${or(SUBTITLE_TAGS)}))?$)`,
  "giu"
);

function clutterBracket(strict) {
  // [Action, Drama] or {ENG-XViD-MP3-DVDRiP}
  const brackets = ["()", "[]", "{}"];
  return new RegExp(
    brackets
      .map(([open, close]) => {
        const o = quote(open);
        const c = quote(close);
        const notOpenClose = `[^${o}${c}]+?`;
        const contains = strict ? `[^a-z0-9()\\[\\]{}]` : `[a-zA-Z]`;
        return `${o}(${notOpenClose}${contains}${notOpenClose})${c}`;
      })
      .join("|"),
    "giu"
  );
}

function releaseGroupPatterns(strict) {
  const flags = strict ? "gu" : "giu";
  return compileList(
    releaseGroups,
    groups => {
      const group = `(?:${NOT_ALNUM_BEFORE}(?:${groups})${NOT_ALNUM_AFTER}[!-\\/:-@\\[-\`{-~]??)+`;
      return `(?<=^[^a-zA-Z0-9]*)${group}|${group}(?=[^a-zA-Z0-9]*$)`;
    },
    flags
  );
}

const releaseGroupTrim = compileList(
  releaseGroups,
  groups => `(?<=\\[|\\(|^)(?:${groups})(?=\\]|\\)|-)|(?<=\\[|\\(|-)(?:${groups})(?=\\]|\\)|$)`
);

const blacklist = compileList(queryBlacklist, s => `${NOT_ALNUM_BEFORE}(?:${s})${NOT_ALNUM_AFTER}`);

// Folder names that carry no title ("Movies", "Downloads", "eng", "1080", …).
const structureRoot = compileList(
  queryBlacklist.filter(s => s.startsWith("^") && s.endsWith("$")),
  s => `^(?:${s})$`,
  "iu"
);

const STOPWORDS = strict => [
  subtitleLanguageTag,
  strict ? languageTagStrict : languageTagLenient,
  videoSource,
  videoTags,
  strict ? videoFormatStrict : videoFormatLenient,
  RESOLUTION,
  stereoscopic3d
];

const BLACKLIST = strict => [
  EMBEDDED_CHECKSUM,
  subtitleLanguageTag,
  ...releaseGroupTrim,
  ...blacklist,
  strict ? languageTagStrict : languageTagLenient,
  clutterBracket(strict),
  ...releaseGroupPatterns(strict),
  videoSource,
  videoTags,
  strict ? videoFormatStrict : videoFormatLenient,
  RESOLUTION,
  stereoscopic3d
];

const cache = { true: null, false: null };
function patterns(strict) {
  return (cache[strict] ??= { stopwords: STOPWORDS(strict), blacklist: BLACKLIST(strict) });
}

/* ---------- Normalization ---------- */

const APOSTROPHE = /['`´‘’ʻ]+/gu;
const PUNCTUATION_OR_SPACE = /[\p{P}\p{S}\s]+/gu;

export function normalizePunctuation(name) {
  return String(name).replace(APOSTROPHE, "").replace(PUNCTUATION_OR_SPACE, " ").trim();
}

export function trimTrailingPunctuation(name) {
  return String(name).replace(/[!?.]+$/u, "").trim();
}

export function removeTrailingBrackets(name) {
  return String(name).replace(/(?<!^)[(]([^)]*)[)]$/u, "").trim();
}

function clean(item, list) {
  for (const re of list) item = item.replace(re, "");
  return item;
}

function substringBefore(item, list) {
  for (const re of list) {
    re.lastIndex = 0;
    const match = re.exec(item);
    re.lastIndex = 0;
    if (match) {
      const head = item.slice(0, match.index);
      if (normalizePunctuation(head).length >= 3) item = head; // keep enough to search for
    }
  }
  return item;
}

/**
 * Strip release info (source, codec, resolution, release group, junk words).
 * strict cleans tags out wherever they are; non-strict cuts the name at the
 * first tag, which also drops unknown junk that follows it.
 */
export function stripReleaseInfo(names, strict = true) {
  const list = Array.isArray(names) ? names : [names];
  const { stopwords, blacklist: black } = patterns(strict);
  const out = list
    .map(name => {
      const head = strict ? clean(name, stopwords) : substringBefore(name, stopwords);
      return normalizePunctuation(clean(head, black));
    })
    .filter(s => s.length > 0);
  return Array.isArray(names) ? out : out[0] || "";
}

/** Drop terms that are nothing but blacklisted words. */
export function stripBlacklistedTerms(terms) {
  return terms.filter(term => clean(term, blacklist).trim().length > 0);
}

/* ---------- Folders ---------- */

const MEDIA_ROOTS = ["/Volumes", "/Users", "/home", "/mnt", "/media", "/run/media"];
const volumeRoots = new Set(["/", os.homedir()]);
for (const root of MEDIA_ROOTS) {
  volumeRoots.add(root);
  try {
    for (const child of fs.readdirSync(root)) volumeRoots.add(path.join(root, child));
  } catch {
    // not present on this system
  }
}

/** True for folders whose name says nothing about the movie (volume roots, "Movies", …). */
export function isStructureRoot(folder, extraRoots = []) {
  if (!folder || folder === path.dirname(folder)) return true;
  if (volumeRoots.has(folder) || extraRoots.includes(folder)) return true;
  if (path.dirname(path.dirname(folder)) === "/run/media") return true;
  if (path.dirname(folder) === os.homedir()) return true;
  const name = path.basename(folder);
  return structureRoot.some(re => re.test(name));
}

/** The first meaningful parent folder (at most 2 levels up), or null. */
export function guessMovieFolder(filePath, extraRoots = []) {
  let folder = path.dirname(filePath);
  for (let i = 0; i < 2 && !isStructureRoot(folder, extraRoots); i++, folder = path.dirname(folder)) {
    if (stripReleaseInfo(path.basename(folder)).length > 0) return folder;
  }
  return null;
}

/* ---------- Names and years ---------- */

const MAX_YEAR = new Date().getFullYear() + 2;
const saneYear = y => y >= 1880 && y <= MAX_YEAR;

/** All plausible years in a string. */
export function parseMovieYear(name) {
  return (String(name).match(/\d+/g) || []).map(Number).filter(saneYear);
}

/** "Name (Year)" (strict) or "Name … Year" (non-strict) → "Name Year", else null. */
export function reduceMovieName(name, strict) {
  const re = strict ? /^(.+)[[(]((?:19|20)\d{2})[\])]/u : /^(.+?)((?:19|20)\d{2})/u;
  const match = String(name).match(re);
  if (match && saneYear(Number(match[2]))) {
    return `${trimTrailingPunctuation(match[1]).trim()} ${match[2]}`;
  }
  return null;
}

/** Order names so the most reliable "Name Year" forms come first. */
export function reduceMovieNamePermutations(terms) {
  const names = [];
  for (const term of terms) {
    const strict = reduceMovieName(term, true);
    if (strict) {
      names.unshift(strict);
    } else {
      names.push(term); // unsure: keep the original, and also try a non-strict reduce
      const lenient = reduceMovieName(term, false);
      if (lenient) names.push(lenient);
    }
  }
  return [...new Set(names)];
}

/** File name without its extension. */
export function baseName(filePath) {
  const name = path.basename(filePath);
  const ext = path.extname(name);
  return ext && ext.length <= 6 ? name.slice(0, -ext.length) : name;
}
