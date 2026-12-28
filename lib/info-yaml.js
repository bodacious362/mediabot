// info.yaml: what a title folder is (its match), what TheMovieDB says about it,
// its kid friendly status, its main video file (a show: its lowest quality one, see
// show-quality.js), and the file it first came from.
//
//   name: "X-Men"
//   year: 2000
//   rating: "PG-13"
//   ratings: ["PG-13"]
//   genres: ["Action", "Science Fiction"]
//   imdb_id: "tt0120903"
//   subtitle_priority: high        (high, normal or low; normal when missing)
//
//   filter:                        (a server's label: false keeps this title off that server's media drive; see backup/filter.js)
//     lattepanda: false
//
//   matching:                    (see matching.js)
//     status: complete
//     method: manual
//     auto_match_confidence: 97
//     matched_on: "2026-12-02"
//     review_required: false
//     review_reason: null
//
//   the_movie_db:
//     id: 36657
//     runtime: 104
//     ...
//
//   kid_friendly:
//     value: false
//     method: auto
//
//   file:
//     name: "X-Men 2000.mkv"
//     ...
//
//   subtitles:                     (a show's says how many episodes have them; see subtitles/record.js)
//     eng:
//       status: complete
//       source: opensubtitles      (or origin)
//       sync_status: complete      (or not_checked, or doubtful)
//
//   original_file:
//     name: "X-Men.2000.720p.BluRay.x264.mkv"
//     folder: "X-Men.2000.720p.BluRay.x264-GROUP"
//
//   previous_matches:
//     - the_movie_db_id: 36658
//       name: "X2"
//       year: 2003
//       method: auto
//       matched_on: "2026-11-02"
//
// Only this much YAML is read: top-level `key: value` lines, one level of
// indented sections (whose keys can have one more level under them) or lists of
// `- key: value` items, flow lists of strings, and `#` comment lines. Files in the
// older layouts (the_movie_db_id, file_runtime, original_filename, … and the match's
// confidence, auto_match_confidence and matched_on at the top level) are read as the
// new one, and rewritten in it when they are read from a title's folder.
// original_file is set once, when the title is first seen, and never changed.
// matched_on is the day the current match was made; when a title gets another
// match, the one it had goes on the end of previous_matches.
import fs from "node:fs/promises";
import path from "node:path";
import { parseKidFriendly } from "./kids.js";
import { NOT_STARTED, matchingFromConfidence, reviewStatus } from "./matching.js";

export const INFO_FILE = "info.yaml";

const TOP_ORDER = ["name", "year", "type", "rating", "ratings", "genres", "imdb_id", "subtitle_priority"];
const SECTION_ORDER = {
  matching: Object.keys(NOT_STARTED),
  the_movie_db: ["id", "name", "year", "runtime", "release_date", "original_title", "original_language", "collection",
    "directors", "created_by", "cast", "tvdb_id", "overview"],
  kid_friendly: ["value", "method"],
  file: ["name", "size", "runtime", "resolution", "dimensions", "video_codec", "audio_codec", "audio_channels",
    "audio_languages", "subtitle_languages", "unreadable"],
  subtitles: ["eng"],
  lowest_quality: ["file", "resolution", "dimensions", "files_scanned", "unreadable_files"],
  original_file: ["name", "folder"],
  previous_matches: ["the_movie_db_id", "name", "year", "method", "matched_on"] // each item's
};
const SUBTITLE_ORDER = ["status", "source", "videos", "with_subtitles", "sync_status"]; // each language's, under subtitles
// Written without quotes when they are a plain word.
const BARE = new Set(["type", "original_language", "resolution", "video_codec", "audio_codec", "method", "subtitle_priority",
  ...SUBTITLE_ORDER]);

// The old flat layout's keys, and where they live now.
const LEGACY = {
  the_movie_db_id: ["the_movie_db", "id"],
  ...Object.fromEntries(["runtime", "release_date", "original_title", "original_language", "collection",
    "directors", "created_by", "cast", "tvdb_id", "overview"].map(k => [k, ["the_movie_db", k]])),
  ...Object.fromEntries(SECTION_ORDER.file.map(k => [`file_${k}`, ["file", k]])),
  original_filename: ["original_file", "name"]
};

const isSection = value => value != null && typeof value === "object" && !Array.isArray(value);
const isRecordList = value => Array.isArray(value) && value.length > 0 && value.every(isSection);

/* ---------- reading ---------- */

/** One scalar or flow list as written after `key:`. */
function parseValue(raw) {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1).replaceAll("''", "'");
  if (text.startsWith("[")) return parseYamlList(text);
  const plain = text.replace(/\s+#.*$/, ""); // trailing comment
  if (plain === "" || plain === "null" || plain === "~") return null;
  if (plain === "true") return true;
  if (plain === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(plain)) return Number(plain);
  return plain;
}

/** A kid_friendly in the section form, from either layout's value; null when unknown. */
export function kidFriendlySection(value) {
  const parsed = parseKidFriendly(value);
  if (!parsed) return null;
  const [method, answer] = parsed.split("_");
  return { value: answer === "yes", method };
}

/** The parent folder of an original_path (relative to the input folder), or null when it had none. */
function folderOfPath(relPath) {
  const dir = path.posix.dirname(String(relPath).replaceAll("\\", "/"));
  return dir && dir !== "." ? path.posix.basename(dir) : null;
}

/** Old flat keys moved into their sections; values already in a section win. */
function fromLegacy(data) {
  let legacy = false;
  const put = (section, key, value) => {
    data[section] = isSection(data[section]) ? data[section] : {};
    if (!(key in data[section])) data[section][key] = value;
  };
  for (const [old, [section, key]] of Object.entries(LEGACY)) {
    if (!(old in data)) continue;
    legacy = true;
    put(section, key, data[old]);
    delete data[old];
  }
  if ("original_path" in data) {
    legacy = true;
    put("original_file", "folder", data.original_path == null ? null : folderOfPath(data.original_path));
    delete data.original_path;
  }
  const OLD_MATCH = ["confidence", "auto_match_confidence", "matched_on"];
  if (OLD_MATCH.some(key => key in data)) {
    legacy = true;
    const section = isSection(data.matching) ? data.matching : {};
    // Next to a matching section, the old keys are the newer: only an older version still writes them.
    const old = matchingFromConfidence({ ...section, ...data });
    data.matching = "confidence" in data ? { ...section, ...old }
      : { ...old, ...section, auto_match_confidence: old.auto_match_confidence, matched_on: old.matched_on };
    for (const key of OLD_MATCH) delete data[key];
  }
  if ("kid_friendly" in data && !isSection(data.kid_friendly)) {
    legacy = true;
    const section = kidFriendlySection(data.kid_friendly);
    if (section) data.kid_friendly = section;
    else delete data.kid_friendly;
  }
  return legacy;
}

/**
 * An info.yaml's text read: { data, comments, legacy, whole, unread }. legacy: it was in an older layout;
 * whole: every line was understood, so that writing it again loses nothing; unread: the lines that
 * weren't, [{ line, text, repeated }] (repeated: its key was there already).
 */
export function parseInfoDoc(text) {
  const data = {};
  const comments = [];
  const unread = [];
  let section = null;
  let nested = null; // the last `key:` in a section with nothing after it: { key, indent }
  for (const [n, line] of String(text).split(/\r?\n/).entries()) {
    const skipped = (repeated = false) => unread.push({ line: n + 1, text: line, repeated });
    if (/^\s*#/.test(line)) {
      if (!/^\s/.test(line)) comments.push(line);
      else skipped();
      continue;
    }
    // "  - key: value" starts an item of a list; the item's next keys follow indented.
    const item = section && /^\s+-\s+([A-Za-z0-9_]+)\s*:(.*)$/.exec(line);
    if (item) {
      nested = null;
      if (!Array.isArray(data[section])) data[section] = [];
      data[section].push({ [item[1]]: parseValue(item[2]) });
      continue;
    }
    const match = /^(\s*)([A-Za-z0-9_]+)\s*:(.*)$/.exec(line);
    if (!match) {
      if (line.trim()) skipped();
      continue;
    }
    const [, indent, key, rest] = match;
    if (indent && section) {
      if (nested && indent.length > nested.indent) {
        (data[section][nested.key] ??= {})[key] = parseValue(rest);
        continue;
      }
      nested = !Array.isArray(data[section]) && rest.trim() === "" ? { key, indent: indent.length } : null;
      const target = Array.isArray(data[section]) ? data[section].at(-1) : data[section];
      if (Object.hasOwn(target, key)) skipped(true);
      target[key] = parseValue(rest);
    } else if (!indent) {
      nested = null;
      if (Object.hasOwn(data, key)) skipped(true);
      if (rest.trim() === "") {
        data[key] = {};
        section = key;
      } else {
        data[key] = parseValue(rest);
        section = null;
      }
    } else skipped(); // indented, but not under a section
  }
  // A `key:` with nothing under it is an empty value, not a section.
  for (const [key, value] of Object.entries(data)) if (isSection(value) && !Object.keys(value).length) data[key] = null;
  const legacy = fromLegacy(data);
  return { data, comments, legacy, whole: !unread.length, unread };
}

/** An info.yaml's text read into its values (the new layout, whatever the file's). */
export function parseInfoYaml(text) {
  return parseInfoDoc(text).data;
}

/* Changes to one file take turns, so that none is lost between another's reading and writing. */
const turns = new Map(); // file -> the last one's promise
async function inTurn(file, task) {
  const turn = (turns.get(file) || Promise.resolve()).then(task);
  const settled = turn.catch(() => {});
  turns.set(file, settled);
  try {
    return await turn;
  } finally {
    if (turns.get(file) === settled) turns.delete(file);
  }
}

/** Write a whole file to a temp file first, so a failure never leaves half a file. */
async function writeWhole(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, text);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

const notUpgraded = new Set(); // files that couldn't be rewritten: said once

/** Rewrite a file that is in an older layout in the current one; failing to is no problem, it can still be read. */
async function upgrade(file) {
  try {
    await inTurn(file, async () => {
      const { data, comments, legacy, whole } = parseInfoDoc(await fs.readFile(file, "utf8"));
      if (legacy && whole) await writeWhole(file, formatInfoYaml(data, comments));
      else if (legacy) throw new Error("it has lines this program doesn't understand, which would be lost");
    });
    notUpgraded.delete(file);
  } catch (error) {
    if (error.code === "ENOENT" || notUpgraded.has(file)) return;
    notUpgraded.add(file);
    console.warn(`[info.yaml] ${file} stays in the old layout: ${error.message}`);
  }
}

/** Read and parse a folder's info.yaml, and bring an old one up to date; null when it has none. */
export async function readInfoYaml(folderPath) {
  const file = path.join(folderPath, INFO_FILE);
  try {
    const { data, legacy } = parseInfoDoc(await fs.readFile(file, "utf8"));
    if (legacy) await upgrade(file);
    return data;
  } catch (error) {
    // ENOTDIR: a video file directly in the library, with no folder of its own.
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

/** A list read back (an array, a flow list or a comma-separated string); [] when missing. */
export function parseYamlList(value) {
  if (value == null || value === "") return [];
  if (Array.isArray(value)) return value.map(String);
  const text = String(value).trim();
  if (text.startsWith("[")) {
    try {
      const list = JSON.parse(text);
      if (Array.isArray(list)) return list.map(String);
    } catch {
      return text.slice(1, -1).split(",").map(s => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    }
  }
  return text.split(",").map(s => s.trim()).filter(Boolean);
}

/* ---------- writing ---------- */

/** A value as info.yaml writes it. */
function formatValue(key, value) {
  if (value == null) return "null";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(i => JSON.stringify(String(i))).join(", ")}]`;
  const text = String(value);
  const plainWord = /^[A-Za-z0-9_.\-]+$/.test(text) && !/^(true|false|null|~|-?\d+(\.\d+)?)$/.test(text);
  return BARE.has(key) && plainWord ? text : JSON.stringify(text);
}

/** Keys in their usual order, then any others in the order they came. */
const ordered = (object, order) => [...order.filter(k => k in object), ...Object.keys(object).filter(k => !order.includes(k))];

/** The text of an info.yaml with these values (and top-level comment lines). */
export function formatInfoYaml(data, comments = []) {
  const lines = [...comments];
  const keys = ordered(data, TOP_ORDER);
  for (const key of keys) {
    if (!isSection(data[key]) && !isRecordList(data[key]) && data[key] !== undefined) lines.push(`${key}: ${formatValue(key, data[key])}`);
  }
  for (const key of ordered(data, Object.keys(SECTION_ORDER))) {
    const section = data[key];
    if (!isSection(section)) continue;
    const subKeys = ordered(section, SECTION_ORDER[key] || []).filter(k => section[k] !== undefined);
    if (!subKeys.length) continue;
    lines.push("", `${key}:`);
    for (const sub of subKeys) {
      const value = section[sub];
      if (!isSection(value)) {
        lines.push(`  ${sub}: ${formatValue(sub, value)}`);
        continue;
      }
      lines.push(`  ${sub}:`);
      for (const k of ordered(value, key === "subtitles" ? SUBTITLE_ORDER : [])) lines.push(`    ${k}: ${formatValue(k, value[k])}`);
    }
  }
  for (const key of keys) {
    if (!isRecordList(data[key])) continue;
    lines.push("", `${key}:`);
    for (const item of data[key]) {
      ordered(item, SECTION_ORDER[key] || []).filter(k => item[k] !== undefined)
        .forEach((sub, i) => lines.push(`  ${i ? " " : "-"} ${sub}: ${formatValue(sub, item[sub])}`));
    }
  }
  return lines.join("\n") + "\n";
}

/**
 * `values` put into `data` (both in the new layout): a section's keys are set one by
 * one, the rest of it kept; kid_friendly may be given as "auto_yes" etc.;
 * original_file only fills in what isn't there yet; matching always gets all its keys; a language of subtitles is
 * replaced as a whole, and null takes it out.
 */
export function mergeInfo(data, values, { today = new Date() } = {}) {
  const changed = rematch(data, values, today);
  const out = { ...data, ...changed, matching: { ...NOT_STARTED, ...(isSection(data.matching) ? data.matching : {}), ...changed.matching } };
  // Another title: what TheMovieDB said about the old one goes (it's in previous_matches).
  if (changed.previous_matches) delete out.the_movie_db;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (key === "kid_friendly" && !isSection(value)) {
      const section = kidFriendlySection(value);
      if (section) out.kid_friendly = section;
      continue;
    }
    if (isSection(value)) {
      const current = isSection(out[key]) ? out[key] : {};
      const next = { ...current };
      for (const [sub, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (key === "original_file" && current[sub] != null) continue; // set once
        if (key === "subtitles" && v === null) delete next[sub];
        else next[sub] = v;
      }
      out[key] = next;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Today as info.yaml writes dates: "2026-12-10" (local time). */
export function infoDate(date = new Date()) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * What changes when `values` give a title a match: { matching: { matched_on } } for a
 * first match, and also previous_matches, with the old match at the end, when it was
 * another title (another id, or a movie becoming a TV show or back). Empty
 * when the match stays the same or `values` don't set one.
 */
function rematch(data, values, today) {
  const id = values.the_movie_db?.id;
  if (id == null) return {};
  const oldId = data.the_movie_db?.id ?? null;
  const type = "type" in values ? values.type : data.type;
  if (oldId != null && Number(oldId) === Number(id) && (type ?? "movie") === (data.type ?? "movie")) return {};
  if (oldId == null) return { matching: { matched_on: infoDate(today) } };
  return {
    matching: { matched_on: infoDate(today), auto_match_confidence: null }, // the old match's doesn't count for this one
    previous_matches: [
      ...(Array.isArray(data.previous_matches) ? data.previous_matches : []),
      {
        the_movie_db_id: oldId,
        name: data.name ?? data.the_movie_db?.name ?? null,
        year: data.year ?? data.the_movie_db?.year ?? null,
        method: reviewStatus(data) === "confirmed" ? "manual" : "auto",
        matched_on: data.matching?.matched_on ?? null
      }
    ]
  };
}

/** Every value as one flat map of written values: { "the_movie_db.id": "862", … }. */
function flatten(data) {
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (isRecordList(value)) out[key] = JSON.stringify(value);
    else if (isSection(value)) for (const [sub, v] of Object.entries(value)) out[`${key}.${sub}`] = isSection(v) ? JSON.stringify(v) : formatValue(sub, v);
    else out[key] = formatValue(key, value);
  }
  return out;
}

async function readDoc(file) {
  try {
    return parseInfoDoc(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { data: {}, comments: [], legacy: false };
  }
}

/**
 * Which of `values` would change a folder's info.yaml: { "file.runtime": { from, to } }
 * with the values as written (from is null when there was none).
 */
export async function infoYamlChanges(folderPath, values) {
  const { data } = await readDoc(path.join(folderPath, INFO_FILE));
  const before = flatten(data);
  const after = flatten(mergeInfo(data, values));
  const changes = {};
  for (const [key, to] of Object.entries(after)) {
    const from = before[key] ?? null;
    if (from !== to) changes[key] = { from, to };
  }
  return changes;
}

/**
 * Set some values of a folder's info.yaml (see mergeInfo), keeping everything else
 * (a missing file is created). Top-level comment lines matching `removeComments`
 * are dropped. The whole file is written in the current layout, which loses lines this program
 * can't read: with `careful` (for changes nobody asked for) such a file is left alone, and it throws.
 */
export async function updateInfoYaml(folderPath, values, { removeComments = null, careful = false } = {}) {
  const file = path.join(folderPath, INFO_FILE);
  await inTurn(file, async () => {
    const { data, comments, whole = true } = await readDoc(file);
    if (careful && !whole) throw new Error("info.yaml has lines this program doesn't understand, which would be lost");
    await writeWhole(file, formatInfoYaml(mergeInfo(data, values), comments.filter(c => !removeComments?.test(c))));
  });
}
