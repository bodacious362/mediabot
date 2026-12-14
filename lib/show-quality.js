// The lowest quality video of a whole TV show, kept in its info.yaml:
//
//   lowest_quality:
//     file: "Season 01/Show - S01E04 - Title.avi"
//     resolution: 480p
//     dimensions: "640x352"
//     files_scanned: 62
//     unreadable_files: ["Season 02/Show - S02E05 - Title.mkv"]
//
// Review's quality badge and filter use it: a show is only as good as its worst episode.
import fs from "node:fs/promises";
import path from "node:path";
import { listVideoFiles } from "./files.js";
import { infoYamlChanges, readInfoYaml, updateInfoYaml } from "./info-yaml.js";
import { probeFile, qualityLabel } from "./mediainfo.js";

const SCAN_THREADS = 4;

// What ffprobe said about a file, so that one new episode doesn't mean reading all the
// others again: path -> { stamp, width, height }. A file that changed is read again.
const scanned = new Map();

/** { width, height } of a video, { broken: true } when it is damaged, or null when that can't be told. */
async function dimensionsOf(file) {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) return null;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const known = scanned.get(file);
  if (known?.stamp === stamp) return known;
  const { info, broken } = await probeFile(file);
  if (broken) return { broken }; // tried again next time: it may have been a download in progress
  const { width, height } = info;
  if (!width || !height) return null;
  const result = { stamp, width, height };
  scanned.set(file, result);
  return result;
}

/** The lowest_quality section for a show's folder, or null when nothing could be told about its videos. */
export async function lowestQuality(folderPath, { signal } = {}) {
  const videos = await listVideoFiles(folderPath, { recursive: true, signal });
  // The last video was removed: nothing is the lowest any more.
  if (!videos.length) return { file: null, resolution: null, dimensions: null, files_scanned: 0, unreadable_files: [] };

  const read = [];
  const unreadable = [];
  let next = 0;
  const worker = async () => {
    while (next < videos.length) {
      signal?.throwIfAborted();
      const file = videos[next++];
      const size = await dimensionsOf(file);
      if (size?.broken) unreadable.push(path.relative(folderPath, file));
      else if (size) read.push({ file, ...size, label: qualityLabel(size) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCAN_THREADS, videos.length) }, worker));
  unreadable.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!read.length) {
    return unreadable.length
      ? { file: null, resolution: null, dimensions: null, files_scanned: 0, unreadable_files: unreadable }
      : null;
  }

  // By resolution class, then picture size; the first by name when several are the same.
  read.sort((a, b) => parseInt(a.label, 10) - parseInt(b.label, 10)
    || a.width * a.height - b.width * b.height
    || a.file.localeCompare(b.file, undefined, { numeric: true }));
  const worst = read[0];
  return {
    file: path.relative(folderPath, worst.file),
    resolution: worst.label,
    dimensions: `${worst.width}x${worst.height}`,
    files_scanned: read.length,
    unreadable_files: unreadable
  };
}

/**
 * Scan a show's folder and write its lowest_quality to info.yaml (created when missing,
 * unless `onlyKnown`). Returns what changed (see infoYamlChanges), or null when nothing did.
 */
export async function updateShowQuality(folderPath, { signal, onlyKnown = false } = {}) {
  const before = await readInfoYaml(folderPath);
  if (!before && onlyKnown) return null;
  const lowest = await lowestQuality(folderPath, { signal });
  if (!lowest) return null;
  // Read again: the scan can take a while, and the match may have changed meanwhile.
  const info = await readInfoYaml(folderPath);
  // Matched as a movie (only TV matches have a type): not a show.
  if (info?.the_movie_db?.id != null && info.type !== "tv") return null;
  if (!lowest.files_scanned && !lowest.unreadable_files.length && !info?.lowest_quality) return null; // no videos, and none before
  const values = { type: "tv", lowest_quality: lowest };
  const changes = await infoYamlChanges(folderPath, values);
  if (!Object.keys(changes).length) return null;
  await updateInfoYaml(folderPath, values, { careful: true });
  return changes;
}
