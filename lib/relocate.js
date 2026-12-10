// Review "fix in place": move a library folder (a movie or a TV show) to where
// its corrected match belongs, and rename the files in it to the naming convention.
import fs from "node:fs/promises";
import path from "node:path";
import { formatPath } from "./format.js";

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

  return { moved: from !== to, done, skipped };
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

/**
 * What merging `plan.from` into the existing show folder `plan.to` leaves behind
 * in `plan.from`: { leftovers: [relative names], videosLeft: [relative names] }.
 * Files of `skipSeasons` count as leftovers (they are dropped on purpose).
 */
export async function mergeLeftovers(plan, { skipSeasons = [], isVideo = () => false } = {}) {
  const moving = new Set(plan.all.filter(f => !skipSeasons.includes(f.season)).map(f => f.from));
  const left = (await allFiles(plan.from)).filter(f => !moving.has(f));
  const planned = new Set(plan.all.map(f => f.from));
  return {
    leftovers: left.map(f => path.relative(plan.from, f)).sort(),
    // Videos the plan couldn't name: the folder is kept so they aren't lost.
    videosLeft: left.filter(f => isVideo(f) && !planned.has(f)).map(f => path.relative(plan.from, f)).sort()
  };
}

/**
 * Merge a folder holding one or more seasons into a show folder that is already
 * there: every file in `plan.all` ({ from, to, season }) moves to its new name,
 * except those of `skipSeasons`. Never overwrites: a taken name is reported in
 * `skipped` and its file stays. The emptied folder is removed (with its leftover
 * files) only when nothing was skipped and no unnamed video is left in it.
 */
export async function mergeInto(plan, { skipSeasons = [], isVideo = () => false } = {}) {
  const done = [];
  const skipped = [];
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
  // Moved files are gone from plan.from now; what is still there is left over.
  const { leftovers, videosLeft } = await mergeLeftovers(plan, { skipSeasons, isVideo });
  let removed = false;
  if (!skipped.length && !videosLeft.length) {
    await fs.rm(plan.from, { recursive: true });
    removed = true;
  }
  return { done, skipped, removed, leftovers };
}
