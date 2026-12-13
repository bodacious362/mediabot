// A movie's English subtitles as its info.yaml notes them:
//
//   subtitles:
//     eng:
//       status: complete
//       source: opensubtitles      (or origin: they came with the video, inside it or next to it)
//       sync_status: complete      (or not_checked: nobody knows whether their timing fits)
//
// There is no `eng` while the movie has no English subtitles. Shows have none of this: their
// info.yaml is about all their episodes.
import path from "node:path";
import { readInfoYaml, updateInfoYaml } from "../info-yaml.js";
import { probeTracks } from "../mediainfo.js";
import { englishSubtitles } from "./english.js";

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
    if (record !== undefined) await updateInfoYaml(folder, { subtitles: { eng: record } });
  } catch (error) {
    console.warn(`[subtitles] could not update the info.yaml of ${folder}: ${error.message}`);
  }
}
