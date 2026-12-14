// Subtitle tracks inside an .mkv or .mp4 that don't say their language ("und") are marked as
// English when they clearly are: their text reads as English or, for pictures, their
// title says so. Only the label in the file's header changes (mkvpropedit, from
// mkvtoolnix; for an .mp4 see mp4-language.js).
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isoCode } from "../sidecars.js";
import { decode, readsAsEnglish } from "./assume.js";
import { untaggedFiles } from "./english.js";
import { setMp4Language } from "./mp4-language.js";
import { renameTagged } from "./tagged.js";

const run = promisify(execFile);
// mkvtoolnix can't open files with accents in their names without a UTF-8 locale.
const mkvtoolnix = (tool, args) => run(tool, args, { maxBuffer: 1e8, env: { ...process.env, LC_ALL: "C.UTF-8" } });
const PICTURES = /pgs|vobsub|dvbsub/i;
const SAMPLE = { from: 900, seconds: 900 }; // enough dialogue to tell, without reading the whole file

/** The tracks as mkvmerge lists them. Their uids are kept as text: they can be too large for a number. */
async function tracksOf(video) {
  const { stdout } = await mkvtoolnix("mkvmerge", ["-J", video]);
  return JSON.parse(stdout.replace(/("uid":\s*)(\d+)/g, '$1"$2"')).tracks;
}

/** Some of a text track's lines; `n` counts the subtitle tracks from 0. */
async function sampleText(video, n, signal, from = SAMPLE.from, seconds = SAMPLE.seconds) {
  const args = ["-v", "error", "-nostdin", "-ss", String(from), "-t", String(seconds), "-i", video, "-map", `0:s:${n}`, "-f", "srt", "-"];
  return (await run("ffmpeg", args, { maxBuffer: 1e8, timeout: 180_000, signal })).stdout;
}

const isMp4 = video => /\.(mp4|m4v)$/i.test(video);

// Episodes can be too short to skip as much of as of a movie.
const sampleFrom = seconds => (seconds ? Math.min(SAMPLE.from, Math.floor(seconds / 4)) : SAMPLE.from);

/** An .mp4's subtitle tracks: [{ id, language }]. */
async function mp4Tracks(video) {
  const args = ["-v", "error", "-select_streams", "s", "-show_entries", "stream=id:stream_tags=language", "-of", "json", video];
  const { streams = [] } = JSON.parse((await run("ffprobe", args, { timeout: 30_000 })).stdout);
  return streams.map(s => ({ id: Number(s.id), language: s.tags?.language }));
}

async function planMp4Labels(video, { signal, seconds }) {
  const english = [];
  for (const [n, { id, language }] of (await mp4Tracks(video)).entries()) {
    if (!id || (language && language !== "und")) continue;
    const text = await sampleText(video, n, signal, sampleFrom(seconds)).catch(() => {
      signal?.throwIfAborted();
      return ""; // can't be read as text: not clear
    });
    if (readsAsEnglish(text)) english.push(id);
  }
  return english;
}

/** The uids (.mp4: ids) of a video's subtitle tracks without a language that are clearly English. `seconds`: its length, when known. */
export async function planLabels(video, { signal, seconds } = {}) {
  if (isMp4(video)) return planMp4Labels(video, { signal, seconds });
  if (path.extname(video).toLowerCase() !== ".mkv") return [];
  const subtitles = (await tracksOf(video)).filter(t => t.type === "subtitles");
  const english = [];
  for (const [n, { codec, properties: p }] of subtitles.entries()) {
    if (p.language && p.language !== "und") continue;
    const clear = PICTURES.test(`${codec} ${p.codec_id}`) ? /\benglish\b/i.test(p.track_name || "")
      : readsAsEnglish(await sampleText(video, n, signal, sampleFrom(seconds)).catch(error => {
        signal?.throwIfAborted();
        return ""; // can't be read as text: not clear
      }));
    if (clear) english.push(p.uid);
  }
  return english;
}

/** Whether a subtitle track inside a video (of any format) without a language reads as English. `tracks`: probeTracks()'s result. */
export async function insideReadsAsEnglish(video, tracks, { signal } = {}) {
  for (const [n, { language, forced }] of tracks.subtitles.entries()) {
    if (language || forced) continue;
    const text = await sampleText(video, n, signal, sampleFrom(tracks.seconds)).catch(error => {
      signal?.throwIfAborted();
      if (error.killed || error.code === "ENOENT") throw error; // it took too long, or there is no ffmpeg: says nothing about the text
      return ""; // pictures
    });
    if (readsAsEnglish(text)) return true;
  }
  return false;
}

/** Whether a subtitle file of a video whose name doesn't say its language reads as English. */
export async function fileReadsAsEnglish(video, options) {
  for (const file of await untaggedFiles(video, options)) {
    if (readsAsEnglish(decode(await fs.readFile(file)))) return true;
  }
  return false;
}

/**
 * Mark a video's subtitle files whose names don't say their language, but that read as English:
 * "Episode.srt" -> "Episode.eng.srt". Never over another file. Returns the renames: [{ from, to }].
 */
export async function renameEnglishFiles(video, options) {
  const done = [];
  for (const from of await untaggedFiles(video, options)) {
    if (!readsAsEnglish(decode(await fs.readFile(from)))) continue;
    try {
      done.push(...(await renameTagged(video, [from], "eng")));
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  return done;
}

/** Some of a track's text, for someone to read; of all of it when there is nothing where it is usually sampled. null: not text. */
export async function trackText(video, n, seconds) {
  try {
    const text = await sampleText(video, n, undefined, sampleFrom(seconds));
    return /\p{L}/u.test(text) ? text : await sampleText(video, n, undefined, 0, Math.ceil(seconds || 36_000));
  } catch (error) {
    if (error.killed || error.code === "ENOENT") throw new Error("The subtitles inside the video could not be read");
    return null;
  }
}

/** The subtitle tracks without a language that can be given one: [{ uid, n, label, pictures }]; n counts all subtitle tracks from 0. */
export async function unlabelledTracks(video) {
  const none = language => !language || language === "und";
  if (isMp4(video)) {
    return (await mp4Tracks(video)).map((t, n) => ({ ...t, uid: t.id, n, label: `Track ${n + 1} inside the video`, pictures: false }))
      .filter(t => t.uid && none(t.language));
  }
  if (path.extname(video).toLowerCase() !== ".mkv") return [];
  return (await tracksOf(video)).filter(t => t.type === "subtitles")
    .map(({ codec, properties: p }, n) => ({
      uid: p.uid, n, language: p.language, pictures: PICTURES.test(`${codec} ${p.codec_id}`),
      label: `Track ${n + 1} inside the video${p.track_name ? `: ${p.track_name}` : ""}${p.forced_track ? " (forced)" : ""}`
    }))
    .filter(t => none(t.language));
}

export const labelEnglish = (video, uids) => labelTracks(video, uids, "eng");

/** Set the language of these tracks, and check that it worked. Not to be stopped halfway: it writes in the video file. */
export async function labelTracks(video, uids, code) {
  if (isMp4(video)) {
    const wanted = isoCode(code); // .mp4 has the other code of those languages that have two
    await setMp4Language(video, uids, wanted);
    const marked = (await mp4Tracks(video)).filter(t => uids.includes(t.id) && t.language === wanted).length;
    if (marked !== uids.length) throw new Error("the tracks aren't as expected after marking them; check this video");
    return;
  }
  const before = await tracksOf(video);
  try {
    await mkvtoolnix("mkvpropedit", [video, ...uids.flatMap(uid => ["--edit", `track:=${uid}`, "--set", `language=${code}`])]);
  } catch (error) {
    if (error.code !== 1) throw new Error(`mkvpropedit: ${String(error.stdout || error.message).trim().split("\n").pop()}`); // 1: only warnings
  }
  const after = await tracksOf(video);
  const marked = after.filter(t => uids.includes(t.properties.uid) && t.properties.language === code).length;
  if (after.length !== before.length || marked !== uids.length) throw new Error("the tracks aren't as expected after marking them; check this video");
}
