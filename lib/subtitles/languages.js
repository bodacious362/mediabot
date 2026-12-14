// The subtitle languages of a movie, as its info.yaml lists them: those inside the
// video and those of the subtitle files in its folder.
import fs from "node:fs/promises";
import path from "node:path";
import { parseYamlList, readInfoYaml, updateInfoYaml } from "../info-yaml.js";
import { probeTracks } from "../mediainfo.js";
import { isSubtitle, subtitleTags } from "../sidecars.js";

/** Subtitle languages from the subtitle files in a title's folder and its Subs folders ("eng", "spa", …). */
export async function externalSubtitleLanguages(folderPath) {
  const langs = [];
  const visit = async (dir, depth) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isDirectory() && depth < 2) await visit(path.join(dir, e.name), depth + 1);
      else if (isSubtitle(e.name)) {
        const lang = subtitleTags(e.name).split(".")[1];
        if (lang) langs.push(lang);
      }
    }
  };
  await visit(folderPath, 0);
  return langs;
}

/**
 * Work out a movie's subtitle_languages again after a subtitle file came or went.
 * It is only a note in its info.yaml: failing to update it is no problem.
 */
export async function refreshSubtitleLanguages(folderPath) {
  try {
    const { file } = (await readInfoYaml(folderPath)) || {};
    if (!file?.name) return;
    const tracks = await probeTracks(path.join(folderPath, file.name));
    if (!tracks) return;
    const inside = tracks.subtitles.map(s => s.language).filter(Boolean);
    const languages = [...new Set([...inside, ...(await externalSubtitleLanguages(folderPath))])];
    if (JSON.stringify(languages) === JSON.stringify(parseYamlList(file.subtitle_languages))) return;
    await updateInfoYaml(folderPath, { file: { subtitle_languages: languages } }, { careful: true });
  } catch (error) {
    console.warn(`[subtitles] could not update the info.yaml of ${folderPath}: ${error.message}`);
  }
}
