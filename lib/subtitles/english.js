// Does a video have English subtitles, in the file itself or next to it?
import fs from "node:fs/promises";
import path from "node:path";
import { isSubtitle, subtitleTags } from "../sidecars.js";

const SUBS_FOLDER = /^(subs?|subtitles?)$/i;
export const isEnglish = lang => /^(en|eng|english)([-_].*)?$/i.test(lang || "");

const listDir = dir => fs.readdir(dir, { withFileTypes: true }).catch(() => []);
const stemOf = file => path.basename(file, path.extname(file));

/** Subtitle files that are a video's: [{ file, tags }], tags as subtitleTags() reads them: ".eng", ".eng.forced", "" (not known). */
async function externalFiles(video, { alone }) {
  const dir = path.dirname(video);
  const stem = stemOf(video).toLowerCase();
  const out = [];
  const visit = async (folder, { inSubs, ours }) => {
    for (const entry of await listDir(folder)) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (inSubs || SUBS_FOLDER.test(entry.name)) {
          await visit(full, { inSubs: true, ours: ours || entry.name.toLowerCase() === stem });
        }
      } else if (isSubtitle(entry.name)) {
        const name = entry.name.toLowerCase();
        const rest = name.startsWith(stem) ? entry.name.slice(stem.length) : null;
        // Only what follows the video's name: a title's own words ("The English Patient") aren't a language.
        if (rest !== null && !/^[\p{L}\p{N}]/u.test(rest)) out.push({ file: full, tags: subtitleTags(`x${rest}`) });
        else if (ours) out.push({ file: full, tags: subtitleTags(entry.name) });
      }
    }
  };
  // A video alone in its folder owns every subtitle there.
  await visit(dir, { inSubs: false, ours: alone });
  return out;
}

/** The English subtitle files of a video (not the forced ones, for foreign parts only), in name order. */
export async function englishFiles(video, options) {
  return (await externalFiles(video, options))
    .filter(({ tags }) => !tags.includes(".forced") && tags.split(".")[1] === "eng").map(f => f.file).sort();
}

/** The subtitle files of a video whose names don't say their language. */
export async function untaggedFiles(video, options) {
  return (await externalFiles(video, options)).filter(({ tags }) => !tags || tags === ".sdh").map(f => f.file);
}

/**
 * "yes", "no", or "unknown" (it has subtitles that don't say their language).
 * Forced ones, for foreign parts only, don't count; with `filesOnly`, nor do those inside the video. `tracks`: probeTracks()'s result.
 */
export async function englishSubtitles(video, tracks, { alone = false, filesOnly = false } = {}) {
  const inside = filesOnly ? [] : tracks.subtitles.filter(s => !s.forced);
  const outside = (await externalFiles(video, { alone })).map(f => f.tags).filter(t => !t.includes(".forced"));
  if (inside.some(s => isEnglish(s.language)) || outside.some(t => t.split(".")[1] === "eng")) return "yes";
  const untagged = inside.some(s => !s.language) || outside.some(t => !t || t === ".sdh");
  return untagged ? "unknown" : "no";
}
