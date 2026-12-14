// A movie's only subtitle file, when its name doesn't say its language, is taken to be
// English and renamed to say so ("Movie.srt" -> "Movie.eng.srt"), unless what is in it
// shows that it isn't.
import fs from "node:fs/promises";
import path from "node:path";
import { isSubtitle, subtitleTags } from "../sidecars.js";
import { isEnglish } from "./english.js";

// Everyday English words that are rare in other languages' text.
const COMMON = new Set(("the you and that what this are have with your for was not but can know just here there they "
  + "he she we my it's i'm don't of is it").split(" "));
const MIN_WORDS = 50; // fewer isn't a movie's subtitles
export const ENGLISH_SHARE = 0.12; // of the words; English dialogue has about 0.3, other languages under 0.05

const stemOf = file => file.slice(0, -path.extname(file).length);

export function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString("utf16le");
  return bytes.toString("utf8"); // in another encoding the plain letters are still right
}

/** How much of a text is everyday English words: { words, share }, share from 0 to 1. */
export function englishShare(text) {
  const words = text.replace(/<[^>]*>|\{[^}]*\}/g, " ").replace(/’/g, "'").toLowerCase().match(/\p{L}[\p{L}']*/gu) || [];
  return { words: words.length, share: words.length ? words.filter(w => COMMON.has(w)).length / words.length : 0 };
}

/** Whether text subtitles could be English: false when they read as another language, or hold next to nothing. */
export function readsAsEnglish(text) {
  const { words, share } = englishShare(text);
  return words >= MIN_WORDS && share >= ENGLISH_SHARE;
}

/** Could this subtitle (its files: one, or an .idx and its .sub) be English? */
async function couldBeEnglish(files) {
  const idx = files.find(f => /\.idx$/i.test(f));
  if (idx) {
    // Pictures, but the .idx lists their languages: "id: en, index: 0".
    const ids = [...(await fs.readFile(idx, "latin1")).matchAll(/^id:\s*([a-z-]+)/gim)].map(m => m[1]).filter(id => id !== "--");
    return !ids.length || ids.some(isEnglish);
  }
  const bytes = await fs.readFile(files[0]);
  if (bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0xba]))) return true; // a .sub of pictures without its .idx: can't tell
  return readsAsEnglish(decode(bytes));
}

async function subtitlesUnder(dir, depth = 0) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < 3) out.push(...(await subtitlesUnder(full, depth + 1)));
    } else if (isSubtitle(entry.name)) out.push(full);
  }
  return out;
}

/**
 * The renames that mark a movie's only subtitle as English: [{ from, to }], empty when there are
 * more, it has a language already, or it isn't English. `video` is alone in its folder.
 */
export async function planAssumeEnglish(video) {
  const files = await subtitlesUnder(path.dirname(video));
  if (!files.length || new Set(files.map(stemOf)).size !== 1) return [];
  // Two formats of the same one are only a pair when they are an .idx and its .sub.
  const exts = files.map(f => path.extname(f).toLowerCase()).sort().join();
  if (files.length > 1 && exts !== ".idx,.sub") return [];

  const title = path.basename(stemOf(video));
  const name = path.basename(files[0]);
  // Only what follows the video's name: a title's own words ("The English Patient") aren't a language.
  const tags = subtitleTags(name.toLowerCase().startsWith(title.toLowerCase()) ? `x${name.slice(title.length)}` : name);
  if (tags && tags !== ".sdh") return [];
  if (!(await couldBeEnglish(files))) return [];
  return files.map(from => ({ from, to: path.join(path.dirname(from), `${title}.eng${tags}${path.extname(from)}`) }));
}

/** Do planAssumeEnglish()'s renames, never over another file: returns them. */
export async function assumeEnglish(video) {
  const renames = await planAssumeEnglish(video);
  for (const { to } of renames) if (await fs.lstat(to).catch(() => null)) return [];
  const done = [];
  try {
    for (const rename of renames) {
      await fs.rename(rename.from, rename.to);
      done.push(rename);
    }
  } catch (error) {
    for (const { from, to } of done) await fs.rename(to, from).catch(() => {}); // a pair stays a pair
    throw error;
  }
  return renames;
}
