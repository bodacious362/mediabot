// The subtitles of a video that don't say their language, for someone to say which it is:
// some of their lines to read, and the language set in the file's name or the track's label.
import fs from "node:fs/promises";
import path from "node:path";
import { listVideoFiles } from "../files.js";
import { readInfoYaml } from "../info-yaml.js";
import { probeTracks } from "../mediainfo.js";
import { decode, englishShare } from "./assume.js";
import { labelTracks, trackText, unlabelledTracks } from "./embedded.js";
import { englishSubtitles, untaggedFiles } from "./english.js";
import { refreshSubtitleLanguages } from "./languages.js";
import { recordEnglish } from "./record.js";
import { renameTagged } from "./tagged.js";

const LINES = 12;

/** Whether a video is the only one of a movie, so that every subtitle in its folder is its own. */
async function isAlone(video) {
  const folder = path.dirname(video);
  const info = await readInfoYaml(folder).catch(() => null);
  return Boolean(info) && info.type !== "tv" && (await listVideoFiles(folder)).length === 1;
}

function textOf(bytes) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes); // a guess: good enough to recognise most languages
  }
}

/** Some lines of what is said, from a quarter of the way in: the start is often credits or adverts. */
export function sampleLines(text) {
  const dialogue = [...text.matchAll(/^Dialogue:(?:[^,\r\n]*,){9}(.*)$/gm)].map(m => m[1]); // .ass
  const lines = (dialogue.length ? dialogue : text.split(/\r\n|\r|\n/).filter(l => !/-->|^\s*\d+\s*$|^WEBVTT/.test(l)))
    .map(l => l.replace(/<[^>]*>|\{[^}]*\}/g, "").replace(/\\[Nnh]/g, " ").trim())
    .filter(l => /\p{L}/u.test(l));
  const from = lines.length > LINES * 2 ? Math.floor(lines.length / 4) : 0;
  return lines.slice(from, from + LINES).map(l => l.slice(0, 200));
}

/** The subtitle files without a language; an .idx and its .sub are one: [{ id, name, files }]. */
async function filesOf(video, alone) {
  const groups = new Map();
  for (const file of (await untaggedFiles(video, { alone })).sort()) {
    const stem = file.slice(0, -path.extname(file).length);
    groups.set(stem, [...(groups.get(stem) || []), file]);
  }
  return [...groups.values()].flatMap(files => {
    const pair = files.length === 2 && files.map(f => path.extname(f).toLowerCase()).join() === ".idx,.sub";
    return (pair ? [files] : files.map(f => [f])).map(some => {
      const name = path.relative(path.dirname(video), some[0]);
      return { id: `file:${name}`, name, files: some };
    });
  });
}

/** What is shown of a text: { lines, words, share } (see englishShare). */
const summary = text => ({ lines: sampleLines(text), ...englishShare(text) });
const PICTURES = { lines: null };

async function fileSummary([file, ...others]) {
  if (others.length) return PICTURES; // an .idx and its .sub: pictures
  const bytes = await fs.readFile(file);
  if (bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0xba]))) return PICTURES; // a .sub of pictures on its own
  return summary(textOf(bytes));
}

/**
 * A video's subtitles without a language: [{ id, name, lines, words, share }], share being how much of its
 * words are everyday English ones; lines is null, and there is no share, when they are pictures.
 */
export async function unknownSubtitles(video) {
  const out = [];
  for (const { id, name, files } of await filesOf(video, await isAlone(video))) out.push({ id, name, ...(await fileSummary(files)) });
  const { tracks, seconds } = await insideOf(video);
  for (const track of tracks) {
    const text = track.pictures ? null : await trackText(video, track.n, seconds);
    out.push({ id: `track:${track.uid}`, name: track.label, ...(text === null ? PICTURES : summary(text)) });
  }
  return out;
}

/** Whether a video still has subtitles that don't say their language, and none in English. */
export async function isUnknown(video) {
  const tracks = await probeTracks(video);
  return !tracks || (await englishSubtitles(video, tracks, { alone: await isAlone(video) })) === "unknown";
}

async function insideOf(video) {
  const probed = await probeTracks(video);
  if (!probed) throw new Error("The video file could not be read");
  return { probed, seconds: probed.seconds, tracks: probed.subtitles.some(s => !s.language) ? await unlabelledTracks(video) : [] };
}

const gone = () => new Error("These subtitles are no longer there, or have a language by now");

/** Note in info.yaml what subtitles a video has now that they changed; returns what englishSubtitles() says of it. */
async function changed(video, alone) {
  const { probed } = await insideOf(video);
  await refreshSubtitleLanguages(path.dirname(video));
  await recordEnglish(video, { tracks: probed, alone }); // a movie's; a show's is counted by the next scan
  return englishSubtitles(video, probed, { alone });
}

/** Delete one of unknownSubtitles(), when it is a file of its own; the caller has the folder's lock. Returns the same as setSubtitleLanguage(). */
export async function deleteSubtitle(video, id) {
  if (!id.startsWith("file:")) throw new Error("These subtitles are inside the video file, so they can't be deleted on their own");
  const alone = await isAlone(video);
  const found = (await filesOf(video, alone)).find(f => f.id === id);
  if (!found) throw gone();
  for (const file of found.files) {
    await fs.rm(file);
    console.log(`[subtitles] deleted ${file}`);
  }
  return changed(video, alone);
}

/**
 * Set the language (a code of sidecars.js's LANGUAGES) of one of unknownSubtitles(); the caller has the folder's lock.
 * Returns what englishSubtitles() says of the video now: "unknown" when it has others without a language.
 */
export async function setSubtitleLanguage(video, id, code) {
  const alone = await isAlone(video);
  if (id.startsWith("file:")) {
    const found = (await filesOf(video, alone)).find(f => f.id === id);
    if (!found) throw gone();
    await renameTagged(video, found.files, code);
  } else {
    const track = (await insideOf(video)).tracks.find(t => `track:${t.uid}` === id);
    if (!track) throw gone();
    await labelTracks(video, [track.uid], code);
  }
  return changed(video, alone);
}
