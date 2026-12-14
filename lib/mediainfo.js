// Running time, resolution and codecs of a video file, read with ffprobe.
import { spawn } from "node:child_process";

const FFPROBE_BIN = process.env.FFPROBE_BIN || "ffprobe";

function ffprobe(filePath, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      FFPROBE_BIN,
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
      { windowsHide: true }
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", chunk => (out += chunk));
    child.stderr.on("data", chunk => (err += chunk));
    child.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve(JSON.parse(out || "{}"));
      else {
        const error = new Error(err.trim().split("\n").pop() || `ffprobe exited with code ${code}`);
        error.rejected = code !== null; // null: killed (the timeout)
        reject(error);
      }
    });
  });
}

// Limit concurrent ffprobe processes.
let running = 0;
const queue = [];
async function withSlot(task) {
  if (running >= 4) await new Promise(resolve => queue.push(resolve));
  running++;
  try {
    return await task();
  } finally {
    running--;
    queue.shift()?.();
  }
}

/**
 * The resolution class of a video ("2160p", "1080p", "720p", "576p", "480p", "360p", "240p"),
 * as players like Jellyfin and Plex name it, or null. Films are often cropped to their
 * own shape (a 2.39:1 DVD rip is 720×304, a Blu-ray one 1920×800), so the width counts
 * as much as the height: 720×304 is a DVD picture, 480p, not "304p".
 */
export function qualityLabel({ width, height } = {}) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w && !h) return null;
  if (w >= 3200 || h >= 1800) return "2160p";
  if (w >= 1800 || h >= 1000) return "1080p";
  if (w >= 1200 || h >= 700) return "720p";
  if (h >= 540) return "576p"; // PAL DVD (720×576); a cropped one can't be told from NTSC
  if (w >= 600 || h >= 420) return "480p"; // DVD and other standard definition, 640 or 720 wide
  if (w >= 400 || h >= 300) return "360p";
  return "240p";
}

// In some .mkv files (HandBrake's) the language is only given as "LANGUAGE".
const languageOf = s => {
  const lang = (s.tags?.language || s.tags?.LANGUAGE)?.trim().toLowerCase();
  return lang && lang !== "und" ? lang : null;
};

/**
 * { minutes, width, height, vcodec, acodec, channels, audioLanguages, subtitleLanguages }
 * (languages as tagged in the file, e.g. "eng") or {} if unreadable.
 */
export async function fileInfo(filePath) {
  return (await probeFile(filePath)).info;
}

// The file couldn't be reached, or not in time: says nothing about what is in it.
const NOT_THE_FILE = /permission denied|input\/output error|no such file|stale file handle|transport endpoint/i;

/**
 * fileInfo()'s result as `info`, and whether the file is `broken`: ffprobe ran and
 * rejected it (corrupt, or not fully downloaded), or found no video in it. A timeout,
 * a missing ffprobe or an unreachable file doesn't count as broken.
 */
export async function probeFile(filePath) {
  let data;
  try {
    data = await withSlot(() => ffprobe(filePath));
  } catch (error) {
    return { info: {}, broken: Boolean(error.rejected) && !NOT_THE_FILE.test(error.message) };
  }
  const video = data.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = data.streams?.find(s => s.codec_type === "audio");
  const seconds = Number(data.format?.duration);
  const info = {
    minutes: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds / 60) : null,
    width: video?.width || null,
    height: video?.height || null,
    vcodec: video?.codec_name || null,
    acodec: audio?.codec_name || null,
    channels: audio?.channels || null,
    audioLanguages: [...new Set((data.streams || []).filter(s => s.codec_type === "audio").map(languageOf).filter(Boolean))],
    subtitleLanguages: [...new Set((data.streams || []).filter(s => s.codec_type === "subtitle").map(languageOf).filter(Boolean))]
  };
  return { info, broken: !video?.width || !video?.height };
}

/**
 * A video's length, and whether browsers can be expected to play it as it is, with sound:
 * { seconds, direct }, or null if unreadable. (Chrome plays a film with AC3 or DTS silently.)
 */
export async function playInfo(filePath) {
  const data = await withSlot(() => ffprobe(filePath)).catch(() => null);
  if (!data) return null;
  const streams = data.streams || [];
  const video = streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  return {
    seconds: Number(data.format?.duration) || null,
    direct: /\.(mp4|m4v|mkv)$/i.test(filePath) && video?.codec_name === "h264" && /^yuvj?420p$/.test(video.pix_fmt) &&
      streams.filter(s => s.codec_type === "audio").every(s => ["aac", "mp3"].includes(s.codec_name))
  };
}

/**
 * The languages of a video's sound and subtitle tracks, and its length:
 * { seconds, audio: ["eng", …], subtitles: [{ language, forced }] }, or null if unreadable.
 */
export async function probeTracks(filePath) {
  const data = await withSlot(() => ffprobe(filePath)).catch(() => null);
  if (!data) return null;
  const streams = data.streams || [];
  return {
    seconds: Number(data.format?.duration) || null,
    audio: streams.filter(s => s.codec_type === "audio").map(languageOf).filter(Boolean),
    subtitles: streams.filter(s => s.codec_type === "subtitle").map(s => ({
      language: languageOf(s),
      forced: Boolean(s.disposition?.forced) || /\bforced\b/i.test(s.tags?.title || "")
    }))
  };
}
