// Review: list the titles in a library folder (its subfolders, and the video files directly in it)
// with their info.yaml status.
import fs from "node:fs/promises";
import path from "node:path";
import { isClutter, isVideo } from "./files.js";
import { qualityLabel } from "./mediainfo.js";
import { parseKidFriendly } from "./kids.js";
import { INFO_FILE, parseInfoDoc, parseYamlList } from "./info-yaml.js";

export { infoYamlChanges, readInfoYaml, updateInfoYaml } from "./info-yaml.js";

// review: matched automatically, but the current rules would ask (set by Reanalyse).
export const REVIEW_STATUSES = ["confirmed", "auto", "review", "mismatch", "not_categorised"];

const SKIP_FOLDER = /^(\.|@eaDir$|#recycle$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$)/i;
const READ_THREADS = 16;

/** The review status for a parsed info.yaml (or null when there is none). */
export function reviewStatus(info) {
  const confidence = String(info?.confidence ?? "").trim().toLowerCase();
  return REVIEW_STATUSES.includes(confidence) ? confidence : "not_categorised";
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

/**
 * The resolution class from an info.yaml: worked out again from file.dimensions when
 * it has them (older versions labelled a cropped 720×304 film "304p"), else file.resolution.
 * A TV show's is that of the lowest quality file in it (lowest_quality).
 */
function resolutionOf(info) {
  const file = info?.type === "tv" ? info.lowest_quality : info?.file;
  const [, w, h] = /^(\d+)\s*x\s*(\d+)$/.exec(String(file?.dimensions ?? "").trim()) || [];
  if (w && h) return qualityLabel({ width: Number(w), height: Number(h) });
  const stored = file?.resolution;
  return stored && stored !== "unknown" ? stored : null;
}

/**
 * The video files found broken when last scanned: { count, total, files } or null.
 * A show's are counted over all its videos; a movie's is its main video.
 */
async function unreadableOf(info, folderPath) {
  const tv = info?.type === "tv";
  const listed = tv ? parseYamlList(info.lowest_quality?.unreadable_files)
    : info?.file?.unreadable === true && info.file.name ? [String(info.file.name)] : [];
  // Those deleted since the scan need nothing done any more.
  const there = await Promise.all(listed.map(f => fs.lstat(path.join(folderPath, f)).then(() => true, () => false)));
  const files = listed.filter((f, i) => there[i]);
  if (tv) {
    return files.length ? { count: files.length, total: files.length + (Number(info.lowest_quality.files_scanned) || 0), files } : null;
  }
  return files.length ? { count: 1, total: 1, files } : null;
}

/** One title folder's review row. `sizes: false` skips adding up the folder's size (slow on big libraries). */
export async function reviewFolder(dir, name, { sizes = true } = {}) {
  const full = path.join(dir, name);
  let names = [];
  try {
    names = await fs.readdir(full);
  } catch {
    // unreadable: still listed, as not categorised
  }

  let info = null;
  let legacy = false;
  let error = null;
  if (names.includes(INFO_FILE)) {
    try {
      ({ data: info, legacy } = parseInfoDoc(await fs.readFile(path.join(full, INFO_FILE), "utf8")));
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
  const tmdbId = Number(info?.the_movie_db?.id);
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
    runtime: Number(info?.the_movie_db?.runtime) || null,
    fileRuntime: Number(info?.file?.runtime) || null,
    fileResolution: resolutionOf(info),
    subtitleLanguages: parseYamlList(info?.file?.subtitle_languages), // a movie's: ["eng", …]
    lowestFile: (info?.type === "tv" && info.lowest_quality?.file) || null, // the show's file fileResolution is of
    unreadable: await unreadableOf(info, full),
    kidFriendly: parseKidFriendly(info?.kid_friendly), // "auto_yes", "manual_no", … or null
    kidFriendlyRaw: parseKidFriendly(info?.kid_friendly), // what is written now (null: nothing)
    legacyInfo: legacy, // info.yaml is in the old flat layout (still read; rewritten when next updated)
    originalFilename: info?.original_file?.name || null,
    videos: names.filter(n => isVideo(n) && !n.startsWith(".")).length,
    mainVideo,
    size: sizes ? await folderSize(full) : null,
    error
  };
}

/**
 * The row of a video file sitting directly in the library folder, with no folder of its
 * own (`loose`): not categorised until a match gives it one. `folder` is the file's name.
 * Null for files that aren't a title (samples, trailers).
 */
async function reviewLooseFile(dir, name) {
  const full = path.join(dir, name);
  const stat = await fs.lstat(full).catch(() => null);
  if (!stat || (await isClutter(full, stat.size))) return null;
  const row = await reviewFolder(dir, name, { sizes: false }); // the blanks of a title without info.yaml
  return { ...row, loose: true, videos: 1, mainVideo: name, size: stat.size };
}

/** One entry per title folder (immediate subfolder) of `dir` and per video file directly in it, sorted by name. */
export async function reviewLibrary(dir, { sizes = true } = {}) {
  const root = path.resolve(dir);
  const entries = await fs.readdir(root, { withFileTypes: true });
  const titles = []; // { name, loose }
  for (const entry of entries) {
    if (SKIP_FOLDER.test(entry.name)) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      isDir = (await fs.stat(path.join(root, entry.name)).catch(() => null))?.isDirectory() ?? false;
    }
    if (isDir) titles.push({ name: entry.name, loose: false });
    else if (entry.isFile() && isVideo(entry.name)) titles.push({ name: entry.name, loose: true });
  }
  titles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));

  const rows = new Array(titles.length);
  let next = 0;
  const worker = async () => {
    while (next < titles.length) {
      const i = next++;
      const { name, loose } = titles[i];
      rows[i] = loose ? await reviewLooseFile(root, name) : await reviewFolder(root, name, { sizes });
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_THREADS, titles.length) }, worker));
  const movies = rows.filter(Boolean);

  const counts = Object.fromEntries(REVIEW_STATUSES.map(s => [s, 0]));
  for (const movie of movies) counts[movie.status] += 1;
  return { dir: root, total: movies.length, counts, movies };
}
