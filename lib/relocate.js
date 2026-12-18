// Review "fix in place": move a library folder (a movie or a TV show) to where
// its corrected match belongs, and rename the files in it to the naming convention.
import fs from "node:fs/promises";
import path from "node:path";
import { formatPath } from "./format.js";
import { INFO_FILE } from "./info-yaml.js";
import { safeRelative, sanitizeTree } from "./safe-names.js";
import { findSubtitles } from "./sidecars.js";
import { parseEpisode } from "./tv.js";

// Formats that start with a whole-path binding put a "Movies/", "TV Shows/" or
// "Shows/" folder first. A library folder already is that folder, so it is left out.
const WHOLE_PATH_FORMAT = /^\{\s*(plex|kodi|jellyfin|emby)\s*\}/;
const FAKE_ROOT = "/__library__";

/**
 * A file's path relative to its library folder ("Movies" or "TV Shows"), e.g.
 * "Heat (1995)/Heat (1995).mkv". Throws when the format gives no folder of its own.
 */
export function libraryRelative(format, filePath, match, file = {}, episode = null) {
  if (format.trim().startsWith("/")) throw new Error("The naming convention must be relative to the library folder (not start with /)");
  const full = formatPath(format, filePath, match, file, FAKE_ROOT, episode);
  const segments = path.relative(FAKE_ROOT, full).split(path.sep);
  if (WHOLE_PATH_FORMAT.test(format.trim()) && segments.length > 2) segments.shift();
  if (segments.length < 2 || segments[0] === "..") {
    throw new Error(`The naming convention ${format} must put each title in its own folder, e.g. {n} ({y})/{n} ({y})`);
  }
  return segments.join("/");
}

async function exists(file) {
  return Boolean(await fs.lstat(file).catch(() => null));
}

async function sameEntry(a, b) {
  const [x, y] = await Promise.all([fs.stat(a).catch(() => null), fs.stat(b).catch(() => null)]);
  return Boolean(x && y && x.ino === y.ino && x.dev === y.dev);
}

/** True when moving `from` to `to` would land on a different folder that is already there. */
export async function folderClash(from, to) {
  return from !== to && (await exists(to)) && !(await sameEntry(from, to));
}

export async function moveFolder(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    // Another filesystem: copy everything, then remove the original only once the copy is complete.
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    await fs.rm(from, { recursive: true });
  }
}

/**
 * Carry out a plan from planFix (server.js): move the folder `plan.from` to
 * `plan.to`, then rename the files listed in `plan.files` ({ from, to }, `from`
 * as it was before the folder moved). Never overwrites anything: a file whose
 * new name is taken stays as it is and is reported in `skipped`.
 */
export async function applyFix(plan) {
  const { from, to } = plan;
  const done = [];
  const skipped = [];

  if (from !== to) {
    // A different folder with that name is already there (a case-only rename is the same folder).
    if ((await exists(to)) && !(await sameEntry(from, to))) {
      throw new Error(`${to} already exists. Move or rename it first, then try again.`);
    }
    if (to.startsWith(from + path.sep)) throw new Error(`Can't move ${from} into itself`);
    await moveFolder(from, to);
  }

  const emptied = new Set();
  for (const file of plan.files) {
    const source = path.join(to, path.relative(from, file.from));
    const label = path.relative(to, file.to);
    if (source === file.to) continue;
    try {
      if ((await exists(file.to)) && !(await sameEntry(source, file.to))) {
        skipped.push(`${label}: already exists, left ${path.relative(to, source)} as it is`);
        continue;
      }
      await fs.mkdir(path.dirname(file.to), { recursive: true });
      await fs.rename(source, file.to);
      done.push(label);
      emptied.add(path.dirname(source));
    } catch (error) {
      skipped.push(`${path.relative(to, source)}: ${error.message}`);
    }
  }

  // Remove folders the renames left empty (old season or Subs folders), never the title folder itself.
  const folders = new Set();
  for (let dir of emptied) {
    while (dir.startsWith(to + path.sep)) {
      folders.add(dir);
      dir = path.dirname(dir);
    }
  }
  for (const dir of [...folders].sort((a, b) => b.length - a.length)) await fs.rmdir(dir).catch(() => {});

  // Files the convention didn't name keep theirs: make those safe on every OS too.
  const safe = await sanitizeTree(to);
  done.push(...safe.renamed);
  skipped.push(...safe.skipped);

  return { moved: from !== to, done, skipped };
}

/**
 * Give some videos directly in `folder` a folder of their own next to it, named after the file,
 * with the subtitles named after them: for a folder with several different movies. `reserved`:
 * folder paths not to use, though nothing may be there yet. Returns { folders, restore };
 * restore() puts everything back.
 */
export async function splitVideos(folder, names, { reserved = [] } = {}) {
  const parent = path.dirname(folder);
  const folders = [];
  const moved = []; // { from, to }
  const restore = async () => {
    for (const { from, to } of moved.reverse()) {
      if (await exists(from)) console.warn(`[review] ${from} is taken: left ${to} where it is`);
      else await fs.rename(to, from).catch(error => console.warn(`[review] could not put ${to} back: ${error.message}`));
    }
    for (const dir of folders) await fs.rmdir(dir).catch(() => {}); // only when empty
  };
  // Never joins a folder that is there already: that may be another copy, or another movie.
  const makeFolder = async name => {
    for (let n = 1; ; n++) {
      const dir = path.join(parent, n === 1 ? name : `${name} (${n})`);
      if (reserved.includes(dir)) continue;
      try {
        await fs.mkdir(dir);
        folders.push(dir);
        return dir;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
  };
  try {
    for (const name of names) {
      const from = path.join(folder, name);
      const dir = await makeFolder(path.basename(name, path.extname(name)));
      const to = path.join(dir, name);
      for (const file of [{ from, to }, ...(await findSubtitles(from, to, { owned: false }))]) {
        await fs.rename(file.from, file.to);
        moved.push(file);
      }
    }
  } catch (error) {
    await restore();
    throw error;
  }
  return { folders, restore };
}

async function moveFile(from, to) {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    await fs.unlink(from);
  }
}

/** Every file under a folder, as absolute paths. */
async function allFiles(dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await allFiles(full)));
    else out.push(full);
  }
  return out;
}

/** "season:episode" of a video's name, also for seasons that are years (S2003E01); null when it has none. */
function episodeKeyOf(file) {
  const year = /(?<![a-z0-9])s((?:19|20)\d{2})[ ._-]?e(\d{1,3})(?![0-9])/i.exec(path.basename(file));
  if (year) return `${Number(year[1])}:${Number(year[2])}`;
  const episode = parseEpisode(file);
  return episode ? `${episode.season}:${episode.episodes.join(",")}` : null;
}

/**
 * Move `files` of the folder `from` into the folder `to`, at the same relative
 * paths (made safe on every OS, see safe-names.js). Never overwrites, and never adds a second copy of an episode that is
 * already there: such a file stays and is reported in `skipped`.
 */
async function moveAsIs(from, to, files, isVideo) {
  const done = [];
  const skipped = [];
  const episodes = new Map(); // what `to` has: episode key -> relative path
  for (const file of await allFiles(to)) {
    const key = isVideo(file) && episodeKeyOf(file);
    if (key) episodes.set(key, path.relative(to, file));
  }
  for (const file of files) {
    const rel = path.relative(from, file);
    const target = path.join(to, safeRelative(rel));
    try {
      if (await exists(target)) {
        skipped.push(`${rel}: already exists in ${to}`);
        continue;
      }
      const same = isVideo(file) ? episodes.get(episodeKeyOf(file)) : null;
      if (same) {
        skipped.push(`${rel}: that episode is already there as ${same}`);
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await moveFile(file, target);
      done.push(rel);
    } catch (error) {
      skipped.push(`${rel}: ${error.message}`);
    }
  }
  return { done, skipped };
}

/**
 * Merge a show folder into another folder of the same show without renaming
 * anything. The emptied folder is removed once only its info.yaml is left (the
 * other folder keeps its own); files that couldn't move stay and are in `skipped`.
 */
export async function mergeFolders(from, to, { isVideo = () => false } = {}) {
  const info = path.join(from, INFO_FILE);
  const files = (await allFiles(from)).filter(f => f !== info).sort();
  const { done, skipped } = await moveAsIs(from, to, files, isVideo);
  const removed = (await allFiles(from)).every(f => f === info);
  if (removed) await fs.rm(from, { recursive: true });
  return { done, skipped, removed };
}

/**
 * What merging `plan.from` into the existing show folder `plan.to` does with the
 * files the plan doesn't name: { leftovers, videosLeft } (relative names).
 * videosLeft move as they are, with the files named after them (subtitles);
 * leftovers are deleted. Files of `skipSeasons` count as leftovers (they are
 * dropped on purpose).
 */
export async function mergeLeftovers(plan, { skipSeasons = [], isVideo = () => false } = {}) {
  const moving = new Set(plan.all.filter(f => !skipSeasons.includes(f.season)).map(f => f.from));
  const left = (await allFiles(plan.from)).filter(f => !moving.has(f));
  const planned = new Set(plan.all.map(f => f.from));
  const stems = left.filter(f => isVideo(f) && !planned.has(f)).map(f => f.slice(0, -path.extname(f).length) + ".");
  const isLeft = f => !planned.has(f) && stems.some(stem => f.startsWith(stem));
  const relative = files => files.map(f => path.relative(plan.from, f)).sort();
  return { leftovers: relative(left.filter(f => !isLeft(f))), videosLeft: relative(left.filter(isLeft)) };
}

/**
 * Merge a folder holding one or more seasons into a show folder that is already
 * there: every file in `plan.all` ({ from, to, season }) moves to its new name,
 * except those of `skipSeasons`; videos the plan couldn't name move as they are
 * (listed in `asIs`). Never overwrites: a taken name is reported in `skipped` and
 * its file stays. The emptied folder is removed (with its leftover files) only
 * when nothing was skipped.
 */
export async function mergeInto(plan, { skipSeasons = [], isVideo = () => false } = {}) {
  const done = [];
  const skipped = [];
  const { leftovers, videosLeft } = await mergeLeftovers(plan, { skipSeasons, isVideo });
  for (const file of plan.all) {
    if (skipSeasons.includes(file.season)) continue;
    const label = path.relative(plan.to, file.to);
    try {
      if (await exists(file.to)) {
        skipped.push(`${label}: already exists, left ${path.relative(plan.from, file.from)} where it was`);
        continue;
      }
      await fs.mkdir(path.dirname(file.to), { recursive: true });
      await moveFile(file.from, file.to);
      done.push(label);
    } catch (error) {
      skipped.push(`${path.relative(plan.from, file.from)}: ${error.message}`);
    }
  }
  const rest = await moveAsIs(plan.from, plan.to, videosLeft.map(f => path.join(plan.from, f)), isVideo);
  skipped.push(...rest.skipped);
  let removed = false;
  if (!skipped.length) {
    await fs.rm(plan.from, { recursive: true });
    removed = true;
  }
  return { done, asIs: rest.done, skipped, removed, leftovers };
}
