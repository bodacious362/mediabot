// A movie's English subtitles as its info.yaml notes them:
//
//   subtitles:
//     eng:
//       status: complete
//       source: opensubtitles      (or origin: they came with the video, inside it or next to it)
//       sync_status: complete      (or not_checked: nobody knows whether their timing fits; or
//                                  doubtful: it was looked at, and someone should check it)
//
// There is no `eng` while the movie has no English subtitles. A show's is about all its episodes,
// as they were when its subtitles were last looked at (every night, and by Re-Analyse):
//
//   subtitles:
//     eng:
//       status: partial            (complete: every video has them; or missing: none does)
//       videos: 62
//       with_subtitles: 40
//       sync_status: not_checked   (of all the subtitle files together)
import path from "node:path";
import { readInfoYaml, updateInfoYaml } from "../info-yaml.js";
import { probeTracks } from "../mediainfo.js";
import { englishSubtitles } from "./english.js";

/**
 * What a title's info.yaml says of its English subtitles, in one word (the Library page's Subtitle status):
 * "complete", "needs_sync" (nobody knows whether their timing fits), "missing" (also when only some of a
 * show's episodes have them, or nothing is noted) or "error" (someone should check their timing).
 */
export function subtitleState(info) {
  const { status, sync_status: sync } = info?.subtitles?.eng || {};
  if (sync === "doubtful") return "error";
  if (status !== "complete") return "missing";
  return sync === "complete" ? "complete" : "needs_sync";
}

const ORIGIN = { status: "complete", source: "origin", sync_status: "not_checked" };

/**
 * What to note for subtitles a subtitle-fetch job saved; `result` is the job's. Their timing is
 * only checked when it was fitted to the video without doubts, or when the user `kept` them.
 */
export function fetchedRecord({ offset, doubts = [] }, { kept = false } = {}) {
  const checked = kept || (offset != null && !doubts.length);
  return { status: "complete", source: "opensubtitles", sync_status: checked ? "complete" : "not_checked" };
}

/**
 * What info.yaml should say now: a record, or null without English subtitles. What it says
 * already (`old`) stays while it can be true, also when it was changed by hand.
 */
async function currentRecord(video, tracks, { alone, old, fetched }) {
  if ((await englishSubtitles(video, tracks, { alone })) !== "yes") return null;
  const file = (await englishSubtitles(video, tracks, { alone, filesOnly: true })) === "yes";
  // Downloaded ones are always a file: without one, these are those inside the video.
  if (old?.source && (old.source !== "opensubtitles" || file)) return old;
  return (file && fetched) || ORIGIN;
}

/**
 * The record a movie's info.yaml should get (null: none), or undefined when it is right already.
 * @param {object} [options.tracks]   the video's probeTracks(), when known
 * @param {boolean} [options.alone]   it is the only video in its folder
 * @param {object} [options.fetched]  fetchedRecord() of subtitles that were downloaded for it
 * @param {boolean} [options.replace] don't keep what info.yaml says now
 */
export async function planRecord(video, { tracks = null, alone = false, fetched = null, replace = false } = {}) {
  const info = await readInfoYaml(path.dirname(video));
  if (!info || info.type === "tv") return undefined;
  const old = info.subtitles?.eng ?? null;
  tracks ??= await probeTracks(video);
  if (!tracks) return undefined;
  const record = await currentRecord(video, tracks, { alone, old: replace ? null : old, fetched });
  return JSON.stringify(record) === JSON.stringify(old) ? undefined : record;
}

/**
 * Bring the note in a movie's info.yaml up to date (options: see planRecord); the caller has the
 * folder's lock. It is only a note: failing to update it is no problem.
 */
export async function recordEnglish(video, options) {
  const folder = path.dirname(video);
  try {
    const record = await planRecord(video, options);
    if (record !== undefined) await updateInfoYaml(folder, { subtitles: { eng: record } }, { careful: true });
  } catch (error) {
    console.warn(`[subtitles] could not update the info.yaml of ${folder}: ${error.message}`);
  }
}

/** Set only the sync_status in a title's info.yaml, when it has a note of its subtitles; the caller has the folder's lock. */
export async function recordSync(folder, status) {
  try {
    const old = (await readInfoYaml(folder))?.subtitles?.eng;
    if (!old || old.sync_status === status) return;
    await updateInfoYaml(folder, { subtitles: { eng: { ...old, sync_status: status } } }, { careful: true });
  } catch (error) {
    console.warn(`[subtitles] could not update the info.yaml of ${folder}: ${error.message}`);
  }
}

/** The note for a show's info.yaml, or undefined when it is right already (or there is no info.yaml). */
export async function planShowRecord(folder, { videos, withSubtitles, syncStatus }) {
  const info = await readInfoYaml(folder);
  if (info?.type !== "tv" || !videos) return undefined;
  const record = {
    status: withSubtitles === videos ? "complete" : withSubtitles ? "partial" : "missing",
    videos,
    with_subtitles: withSubtitles,
    sync_status: syncStatus
  };
  return JSON.stringify(record) === JSON.stringify(info.subtitles?.eng) ? undefined : record;
}
