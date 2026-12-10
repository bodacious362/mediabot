// Review: list the movie folders under a library folder with their info.yaml status.
import fs from "node:fs/promises";
import path from "node:path";
import { isVideo } from "./files.js";
import { qualityLabel } from "./mediainfo.js";
import { parseKidFriendly } from "./kids.js";

// review: matched automatically, but the current rules would ask (set by Reanalyse).
export const REVIEW_STATUSES = ["confirmed", "auto", "review", "mismatch", "not_categorised"];

const SKIP_FOLDER = /^(\.|@eaDir$|#recycle$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$)/i;
const READ_THREADS = 16;

/** Parse the flat `key: value` lines of an info.yaml (no nesting, lists or multi-line values). */
export function parseInfoYaml(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replaceAll("''", "'");
    } else {
      value = value.replace(/\s+#.*$/, ""); // trailing comment
    }
    out[match[1]] = value;
  }
  return out;
}

/** The review status for a parsed info.yaml (or null when there is none). */
export function reviewStatus(info) {
  const confidence = String(info?.confidence ?? "").trim().toLowerCase();
  return REVIEW_STATUSES.includes(confidence) ? confidence : "not_categorised";
}

/** Read and parse a folder's info.yaml; null when it has none. */
export async function readInfoYaml(folderPath) {
  try {
    return parseInfoYaml(await fs.readFile(path.join(folderPath, "info.yaml"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** A value as info.yaml writes it: numbers and bare words as they are, text in double quotes. */
function yamlValue(value, bare) {
  if (typeof value === "number") return String(value);
  return bare ? String(value) : JSON.stringify(String(value ?? ""));
}

/**
 * Set some keys of a folder's info.yaml, keeping every other line as it is
 * (a missing file is created). `values` maps keys to values; `bare` lists the
 * keys written without quotes (e.g. confidence: confirmed); lines matching
 * `removeLines` are dropped. Written to a temp
 * file first, so a failure never leaves half a file.
 */
/** A YAML flow list of strings, e.g. ["Animation", "Family"] (also valid JSON). */
export function yamlList(items) {
  return `[${(items || []).map(i => JSON.stringify(String(i))).join(", ")}]`;
}

/** A list written by yamlList (or a plain comma-separated string) read back; [] when missing. */
export function parseYamlList(value) {
  if (value == null || value === "") return [];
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

/**
 * Which of `values` would change a folder's info.yaml, comparing the lines as
 * updateInfoYaml would write them: { key: { from, to } } (from is null when the
 * key is missing). Same options as updateInfoYaml.
 */
export async function infoYamlChanges(folderPath, values, { bare = [] } = {}) {
  let text = "";
  try {
    text = await fs.readFile(path.join(folderPath, "info.yaml"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const lines = text.split(/\r?\n/);
  const changes = {};
  for (const [key, value] of Object.entries(values)) {
    const to = yamlValue(value, bare.includes(key));
    const line = lines.find(l => new RegExp(`^${key}\\s*:`).test(l));
    const from = line == null ? null : line.replace(/^[^:]*:\s*/, "").trim();
    if (from !== to) changes[key] = { from, to };
  }
  return changes;
}

export async function updateInfoYaml(folderPath, values, { bare = [], removeLines = null } = {}) {
  const file = path.join(folderPath, "info.yaml");
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = (text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : []).filter(l => !removeLines?.test(l));
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}: ${yamlValue(value, bare.includes(key))}`;
    const index = lines.findIndex(l => new RegExp(`^${key}\\s*:`).test(l));
    if (index >= 0) lines[index] = line;
    else lines.push(line);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, lines.join(newline) + newline);
  await fs.rename(tmp, file);
}

/** Total bytes of every file under a folder (subfolders included, symlinks not followed); null if unreadable. */
export async function folderSize(folderPath) {
  let bytes = 0;
  const visit = async dir => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map(async entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        // Await first, then add: `bytes += await …` would read bytes before the await and lose parallel additions.
        const size = (await fs.lstat(full).catch(() => null))?.size || 0;
        bytes += size;
      }
    }));
  };
  try {
    if ((await fs.lstat(folderPath)).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  await visit(folderPath);
  return bytes;
}

/** One title folder's review row. `sizes: false` skips adding up the folder's size (slow on big libraries). */
/**
 * The resolution class from an info.yaml: worked out again from file_dimensions when
 * it has them (older versions labelled a cropped 720×304 film "304p"), else file_resolution.
 */
function resolutionOf(info) {
  const [, w, h] = /^(\d+)\s*x\s*(\d+)$/.exec(String(info?.file_dimensions ?? "").trim()) || [];
  if (w && h) return qualityLabel({ width: Number(w), height: Number(h) });
  const stored = info?.file_resolution;
  return stored && stored !== "unknown" ? stored : null;
}

export async function reviewFolder(dir, name, { sizes = true } = {}) {
  const full = path.join(dir, name);
  let names = [];
  try {
    names = await fs.readdir(full);
  } catch {
    // unreadable: still listed, as not categorised
  }

  let info = null;
  let error = null;
  if (names.includes("info.yaml")) {
    try {
      info = parseInfoYaml(await fs.readFile(path.join(full, "info.yaml"), "utf8"));
    } catch (err) {
      error = `Can't read info.yaml: ${err.message}`;
    }
  }

  // The largest video directly in the folder: the movie itself (others are extras or parts).
  let mainVideo = null;
  let mainSize = -1;
  for (const n of names) {
    if (!isVideo(n) || n.startsWith(".")) continue;
    const size = (await fs.stat(path.join(full, n)).catch(() => null))?.size ?? 0;
    if (size > mainSize) [mainVideo, mainSize] = [n, size];
  }

  const year = Number(info?.year);
  const tmdbId = Number(info?.the_movie_db_id);
  return {
    folder: name,
    path: full,
    status: reviewStatus(info),
    confidence: info?.confidence ?? null,
    hasInfo: Boolean(info),
    name: info?.name || null,
    year: Number.isInteger(year) ? year : null,
    rating: info?.rating || null,
    tmdbId: Number.isInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    kind: info?.type === "tv" ? "tv" : "movie",
    ratings: info?.ratings != null ? parseYamlList(info.ratings) : null,
    genres: parseYamlList(info?.genres),
    imdbId: info?.imdb_id || null,
    runtime: Number(info?.runtime) || null,
    fileRuntime: Number(info?.file_runtime) || null,
    fileResolution: resolutionOf(info),
    kidFriendly: parseKidFriendly(info?.kid_friendly), // "auto_yes", "manual_no", … or null
    kidFriendlyRaw: info?.kid_friendly ?? null, // as written, to spot old true/false values
    originalFilename: info?.original_filename || null,
    videos: names.filter(n => isVideo(n) && !n.startsWith(".")).length,
    mainVideo,
    size: sizes ? await folderSize(full) : null,
    error
  };
}

/** One entry per movie folder (immediate subfolder) of `dir`, sorted by folder name. */
export async function reviewLibrary(dir, { sizes = true } = {}) {
  const root = path.resolve(dir);
  const entries = await fs.readdir(root, { withFileTypes: true });
  const folders = [];
  for (const entry of entries) {
    if (SKIP_FOLDER.test(entry.name)) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      isDir = (await fs.stat(path.join(root, entry.name)).catch(() => null))?.isDirectory() ?? false;
    }
    if (isDir) folders.push(entry.name);
  }
  folders.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  const movies = new Array(folders.length);
  let next = 0;
  const worker = async () => {
    while (next < folders.length) {
      const i = next++;
      movies[i] = await reviewFolder(root, folders[i], { sizes });
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_THREADS, folders.length) }, worker));

  const counts = Object.fromEntries(REVIEW_STATUSES.map(s => [s, 0]));
  for (const movie of movies) counts[movie.status] += 1;
  return { dir: root, total: movies.length, counts, movies };
}
