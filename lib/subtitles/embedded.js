// Subtitle tracks inside an .mkv that don't say their language ("und") are marked as
// English when they clearly are: their text reads as English or, for pictures, their
// title says so. Only the label in the file's header changes (mkvpropedit, from mkvtoolnix).
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { readsAsEnglish } from "./assume.js";

const run = promisify(execFile);
const PICTURES = /pgs|vobsub|dvbsub/i;
const SAMPLE = { from: 900, seconds: 900 }; // enough dialogue to tell, without reading the whole file

/** The tracks as mkvmerge lists them. Their uids are kept as text: they can be too large for a number. */
async function tracksOf(video) {
  const { stdout } = await run("mkvmerge", ["-J", video], { maxBuffer: 1e8 });
  return JSON.parse(stdout.replace(/("uid":\s*)(\d+)/g, '$1"$2"')).tracks;
}

/** Some of a text track's lines; `n` counts the subtitle tracks from 0. */
async function sampleText(video, n, signal) {
  const args = ["-v", "error", "-nostdin", "-ss", String(SAMPLE.from), "-t", String(SAMPLE.seconds), "-i", video, "-map", `0:s:${n}`, "-f", "srt", "-"];
  return (await run("ffmpeg", args, { maxBuffer: 1e8, timeout: 180_000, signal })).stdout;
}

/** The uids of a video's subtitle tracks without a language that are clearly English. */
export async function planLabels(video, { signal } = {}) {
  if (path.extname(video).toLowerCase() !== ".mkv") return [];
  const subtitles = (await tracksOf(video)).filter(t => t.type === "subtitles");
  const english = [];
  for (const [n, { codec, properties: p }] of subtitles.entries()) {
    if (p.language && p.language !== "und") continue;
    const clear = PICTURES.test(`${codec} ${p.codec_id}`) ? /\benglish\b/i.test(p.track_name || "")
      : readsAsEnglish(await sampleText(video, n, signal).catch(error => {
        signal?.throwIfAborted();
        return ""; // can't be read as text: not clear
      }));
    if (clear) english.push(p.uid);
  }
  return english;
}

/** Mark these tracks as English, and check that it worked. Not to be stopped halfway: it writes in the video file. */
export async function labelEnglish(video, uids) {
  const before = await tracksOf(video);
  try {
    await run("mkvpropedit", [video, ...uids.flatMap(uid => ["--edit", `track:=${uid}`, "--set", "language=eng"])]);
  } catch (error) {
    if (error.code !== 1) throw new Error(`mkvpropedit: ${String(error.stdout || error.message).trim().split("\n").pop()}`); // 1: only warnings
  }
  const after = await tracksOf(video);
  const marked = after.filter(t => uids.includes(t.properties.uid) && t.properties.language === "eng").length;
  if (after.length !== before.length || marked !== uids.length) throw new Error("the tracks aren't as expected after marking them; check this video");
}
