// Looks through the libraries for videos without English subtitles and queues a
// subtitle-fetch job for each. All it changes in the libraries is what info.yaml says
// about the English subtitles (see record.js), and how those are marked when they don't say their
// language: the name of its only subtitle file (see assume.js), or the label of the track inside
// the video (see embedded.js). Episodes' subtitles are read as well, but
// only marked by Re-Analyse (`mark`), which also marks a movie's when it has several.
import fs from "node:fs/promises";
import path from "node:path";
import { listVideoFiles } from "../../files.js";
import { readInfoYaml, updateInfoYaml } from "../../info-yaml.js";
import { probeTracks } from "../../mediainfo.js";
import { reviewLibrary } from "../../review.js";
import { JsonStore } from "../../store.js";
import { assumeEnglish } from "../../subtitles/assume.js";
import { fileReadsAsEnglish, insideReadsAsEnglish, labelEnglish, planLabels, renameEnglishFiles } from "../../subtitles/embedded.js";
import { englishSubtitles, isEnglish } from "../../subtitles/english.js";
import { refreshSubtitleLanguages } from "../../subtitles/languages.js";
import { parseSubtitlePriority, queuePriority } from "../../subtitles/priority.js";
import { fetchedRecord, planRecord, planShowRecord, recordEnglish } from "../../subtitles/record.js";
import { parseEpisode } from "../../tv.js";
import { FETCH } from "./subtitle-fetch.js";
import { SYNC } from "./subtitle-sync.js";

export const SCAN = "subtitle-scan";
const THREADS = 4;
const READING = 2; // goes up when the tracks are read in another way: those remembered are read again

async function eachLimited(items, threads, task) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(threads, items.length) }, worker));
}

/** Subtitles are only looked up for titles whose match is sure enough. */
export const canFetch = row => !row.loose && Boolean(row.tmdbId) && ["confirmed", "auto"].includes(row.status);

/**
 * @param {object} options
 * @param {Function} options.libraries  the library folders now: [{ label, dir }]
 * @param {string} options.cacheFile    where the files' tracks are remembered, so only new files are read
 * @param {Function} options.syncStatus the sync_status of some videos together (see subtitle-sync.js)
 */
export function subtitleScan({ queue, locks, libraries, cacheFile, syncStatus }) {
  /** Mark a movie's only subtitle as English, when its name has no language: the new file's path, or null. */
  async function markEnglish(video, folder, signal) {
    try {
      const release = await locks.acquire([folder], "Renaming a subtitle", { patient: Boolean(signal), signal });
      try {
        const renames = await assumeEnglish(video);
        if (!renames.length) return null;
        for (const { from, to } of renames) console.log(`[daemon] taken to be English: renamed ${from} to ${path.basename(to)}`);
        await refreshSubtitleLanguages(folder);
        return renames[0].to;
      } finally {
        release();
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[daemon] could not rename the subtitles of ${video}: ${error.message}`);
      return null;
    }
  }

  /** Mark all of a video's subtitle files that read as English, when their names have no language: how many. */
  async function markFiles(video, folder, { alone, signal }) {
    try {
      const release = await locks.acquire([folder], "Renaming subtitles", { patient: Boolean(signal), signal });
      try {
        const renames = await renameEnglishFiles(video, { alone });
        for (const { from, to } of renames) console.log(`[daemon] reads as English: renamed ${from} to ${path.basename(to)}`);
        if (renames.length) await refreshSubtitleLanguages(folder);
        return renames.length;
      } finally {
        release();
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[daemon] could not rename the subtitles of ${video}: ${error.message}`);
      return 0;
    }
  }

  /** Mark the clearly English subtitle tracks inside a video as English: whether there were any (null: it failed). */
  async function labelInside(video, folder, stat, seconds, signal) {
    try {
      const uids = await planLabels(video, { signal, seconds });
      if (!uids.length) return false;
      const release = await locks.acquire([folder], "Marking the language of subtitles", { patient: Boolean(signal), signal });
      try {
        const now = await fs.stat(video);
        if (now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) return false; // replaced meanwhile
        await labelEnglish(video, uids);
        console.log(`[daemon] marked ${uids.length} subtitle track(s) as English in ${video}`);
        await refreshSubtitleLanguages(folder);
        return true;
      } finally {
        release();
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[daemon] could not mark the subtitles inside ${video}: ${error.code === "ENOENT" ? "mkvtoolnix isn't installed" : error.message}`);
      return null;
    }
  }

  /**
   * Whether an episode's subtitles that don't say their language read as English: { english, inside }.
   * `inside` is the answer for those inside the video, to be remembered (undefined: not known).
   */
  async function readEpisode(video, tracks, { known, filesOnly, signal }) {
    let inside = known;
    try {
      if (await fileReadsAsEnglish(video, { alone: false })) return { english: true, inside };
      if (filesOnly) return { english: false, inside };
      inside ??= await insideReadsAsEnglish(video, tracks, { signal });
      return { english: inside, inside };
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[daemon] could not read the subtitles of ${video}: ${error.message}`);
      return { english: false, inside };
    }
  }

  /** Note in a movie's info.yaml whether it has English subtitles, and where they came from. */
  async function note(video, folder, { tracks, alone, signal }) {
    try {
      // Downloaded before info.yaml said so: the job still knows.
      const job = queue.find(FETCH, video);
      const there = job?.result?.to && (await fs.lstat(job.result.to).catch(() => null));
      const fetched = there ? fetchedRecord(job.result, { kept: job.state === "done" && job.result.doubts?.length > 0 }) : null;
      const options = { tracks, alone, fetched };
      if ((await planRecord(video, options)) === undefined) return; // no need to wait for the folder
      const release = await locks.acquire([folder], "Noting a movie's subtitles", { patient: Boolean(signal), signal });
      try {
        await recordEnglish(video, options);
      } finally {
        release();
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[daemon] could not note the subtitles of ${video}: ${error.message}`);
    }
  }

  /** Note in a show's info.yaml how many of its videos have English subtitles. */
  async function noteShow(folder, { videos, withSubtitles, signal }) {
    try {
      const counts = { videos: videos.length, withSubtitles, syncStatus: await syncStatus(videos) };
      if ((await planShowRecord(folder, counts)) === undefined) return; // no need to wait for the folder
      const release = await locks.acquire([folder], "Noting a show's subtitles", { patient: Boolean(signal), signal });
      try {
        const record = await planShowRecord(folder, counts);
        if (record) await updateInfoYaml(folder, { subtitles: { eng: record } }, { careful: true });
      } finally {
        release();
      }
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[daemon] could not note the subtitles of ${folder}: ${error.message}`);
    }
  }

  /**
   * Check a title's videos, and queue a job for each one without English subtitles (not with `enqueue` off).
   * `known`: the tracks remembered by path; `filesOnly`: subtitles inside the video don't count;
   * `mark`: mark every subtitle that reads as English but doesn't say its language, also of episodes. Calls `found(video, { state, seen, job, alone, renamed, labelled })`:
   * state is "yes", "unknown" (language), "missing" (job is null when it can't be looked up) or "unreadable";
   * renamed is the subtitle file that was marked as English, if any; labelled: whether tracks inside the video were.
   */
  async function checkTitle(row, { known, signal, found, filesOnly = false, enqueue = true, mark = false }) {
    const broken = new Set((row.unreadable?.files || []).map(f => path.join(row.path, f)));
    const tv = row.kind === "tv";
    const videos = tv ? await listVideoFiles(row.path, { signal })
      : row.mainVideo ? [path.join(row.path, row.mainVideo)] : [];
    const alone = !tv && row.videos === 1;
    // Read now: a scan can take hours, and it may have been changed since the library was read.
    const level = parseSubtitlePriority((await readInfoYaml(row.path).catch(() => null))?.subtitle_priority);

    const whole = videos.filter(v => !broken.has(v));
    const checked = []; // those that could be read
    let withSubtitles = 0;
    await eachLimited(whole, THREADS, async video => {
      signal?.throwIfAborted();
      let stat = await fs.stat(video).catch(() => null);
      if (!stat) return;
      const old = known[video]?.reading === READING && known[video].size === stat.size && known[video].mtime === stat.mtimeMs ? known[video] : null;
      let tracks = old ? old.tracks : await probeTracks(video);
      if (!tracks) return found(video, { state: "unreadable" });
      let english = await englishSubtitles(video, tracks, { alone, filesOnly });
      const renamed = english === "unknown" && alone ? await markEnglish(video, row.path, signal) : null;
      if (renamed) english = "yes";
      // Looking inside takes a while: videos where it wasn't clear are remembered (unclear), and left alone next time.
      let unclear = old?.unclear;
      let labelled = false;
      const look = mark || (english === "unknown" && !tv && !unclear);
      if (look && !filesOnly && tracks.subtitles.some(s => !s.language)) {
        const result = await labelInside(video, row.path, stat, tracks.seconds, signal);
        labelled = Boolean(result);
        if (labelled) {
          stat = await fs.stat(video);
          tracks = (await probeTracks(video)) || tracks;
          english = await englishSubtitles(video, tracks, { alone });
        } else if (result === false) unclear = true; // null: it failed, so try again next time
      }
      const marked = mark ? await markFiles(video, row.path, { alone, signal }) : 0;
      if (marked) english = await englishSubtitles(video, tracks, { alone, filesOnly });
      let insideEnglish = old?.insideEnglish;
      if (english === "unknown" && tv) {
        const read = await readEpisode(video, tracks, { known: insideEnglish, filesOnly, signal });
        if (read.english) english = "yes";
        insideEnglish = read.inside;
      }
      if (!tv) await note(video, row.path, { tracks, alone, signal });
      checked.push(video);
      if (english === "yes") withSubtitles += 1;
      const seen = { reading: READING, size: stat.size, mtime: stat.mtimeMs, tracks, ...(unclear ? { unclear } : {}), ...(insideEnglish === undefined ? {} : { insideEnglish }) };
      if (english !== "no") return found(video, { state: english, seen, alone, renamed, marked, labelled });
      const episode = tv ? parseEpisode(video) : null;
      if (!enqueue || (tv && episode?.episodes.length !== 1)) return found(video, { state: "missing", seen, job: null });
      // Movies before episodes; of each, those that aren't in English need them most.
      const foreign = tracks.audio.length && !tracks.audio.some(isEnglish);
      const base = (tv ? 3 : 1) + (foreign ? 0 : 1);
      const job = queue.add({
        type: FETCH,
        key: video,
        priority: queuePriority(base, level),
        payload: {
          path: video,
          folder: row.path,
          alone,
          base,
          kind: row.kind,
          name: row.name,
          year: row.year,
          imdbId: row.imdbId,
          tmdbId: row.tmdbId,
          original: row.originalFilename,
          ...(tv ? { season: episode.season, episode: episode.episodes[0] } : {})
        }
      });
      found(video, { state: "missing", seen, job });
    });
    if (tv && !filesOnly) await noteShow(row.path, { videos: checked, withSubtitles, signal });
  }

  /**
   * Check one title now: { jobs, yes, unknown, unreadable, skipped } (counts; skipped: missing but not queued, as the episode number isn't clear),
   * and `inside`: how many only have subtitles inside the video, so that a file could still be added. */
  async function checkNow(row, { filesOnly = false, enqueue = true, mark = false, signal } = {}) {
    const { data: known } = await new JsonStore(cacheFile, {}).load();
    const clear = new Set(); // videos that say their language, or have no subtitles
    const out = { jobs: [], yes: 0, unknown: 0, unreadable: row.unreadable?.count || 0, skipped: 0, inside: 0, renamed: 0, labelled: 0 };
    await checkTitle(row, {
      known,
      signal,
      enqueue,
      filesOnly,
      mark,
      found: async (video, { state, seen, job, alone, renamed, marked, labelled }) => {
        if (state === "yes" || (state === "missing" && !filesOnly)) clear.add(video);
        if (labelled) out.labelled += 1;
        if (renamed || marked) out.renamed += 1;
        if (state !== "missing") {
          out[state] += 1;
          if (seen && (await englishSubtitles(video, seen.tracks, { alone, filesOnly: true })) === "no") out.inside += 1;
        } else if (job) out.jobs.push(job);
        else out.skipped += 1;
      }
    });
    notUnknown(clear);
    return out;
  }

  /** Take videos off the last scan's list of those with subtitles in an unknown language. */
  function notUnknown(videos) {
    const scan = queue.find(SCAN, "nightly");
    const unknown = scan?.result?.unknown;
    if (unknown?.some(v => videos.has(v))) queue.update(scan, { result: { ...scan.result, unknown: unknown.filter(v => !videos.has(v)) } });
  }

  async function run(job, { signal, progress }) {
    const cache = await new JsonStore(cacheFile, {}).load();
    const seen = {};
    const wanted = new Set(); // ids of the jobs that are still needed
    const readable = []; // the library folders that could be read
    const unknown = []; // videos whose subtitles don't say their language
    const renamed = []; // subtitle files marked as English
    const labelled = []; // videos with tracks marked as English
    const skipped = []; // videos that can't be looked up
    const totals = { videos: 0, missing: 0, unmatched: 0, unreadable: 0 };

    const found = (video, result) => {
      totals.videos += 1;
      if (result.renamed) renamed.push(result.renamed);
      if (result.labelled) labelled.push(video);
      if (result.seen) seen[video] = result.seen;
      if (result.state === "unreadable") totals.unreadable += 1;
      else if (result.state === "unknown") unknown.push(video);
      else if (result.state === "missing") {
        totals.missing += 1;
        if (result.job) wanted.add(result.job.id);
        else skipped.push(video);
      }
    };

    for (const { label, dir } of libraries()) {
      let rows;
      try {
        rows = (await reviewLibrary(dir, { sizes: false })).movies;
      } catch (error) {
        console.warn(`[daemon] subtitle scan: can't read ${dir}: ${error.message}`);
        continue;
      }
      if (!rows.length) continue; // an unmounted drive looks like this too
      readable.push(path.resolve(dir));
      for (const [i, row] of rows.entries()) {
        signal.throwIfAborted();
        progress(`${label}: ${i + 1} of ${rows.length}`);
        if (!canFetch(row)) {
          totals.unmatched += 1;
          continue;
        }
        await checkTitle(row, { known: cache.data, signal, found });
      }
    }

    // Jobs for videos that are gone, or have subtitles now. Those in folders that couldn't be read stay.
    for (const old of queue.jobs) {
      if (old.type === SYNC && old.state !== "running" && readable.some(dir => old.key.startsWith(dir + path.sep))
        && !(await fs.stat(old.key).catch(() => null))) queue.remove(old.id);
      if (old.type !== FETCH || wanted.has(old.id) || old.filesOnly) continue; // filesOnly: asked for by hand
      if (!readable.some(dir => old.key.startsWith(dir + path.sep))) continue;
      const there = await fs.stat(old.key).catch(() => null);
      if (!there || (old.state === "waiting" && seen[old.key])) queue.remove(old.id);
    }

    cache.data = seen;
    await cache.save();
    unknown.sort();
    skipped.sort();
    renamed.sort();
    labelled.sort();
    return { state: "done", result: { ...totals, unknown, skipped, renamed, labelled, at: Date.now() } };
  }

  return { type: SCAN, run, checkNow, notUnknown, nightly: 3, priority: 0 };
}
