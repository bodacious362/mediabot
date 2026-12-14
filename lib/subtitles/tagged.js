// Puts a language in the names of subtitle files that don't say theirs.
import fs from "node:fs/promises";
import path from "node:path";

/** "Episode.srt" -> "Episode.eng.srt", "Episode.SDH.srt" -> "Episode.eng.sdh.srt". */
function taggedName(video, file, code) {
  const { dir, name, ext } = path.parse(file);
  // Only what follows the video's name can be a flag: an episode can be called "Say Hi".
  const title = path.parse(video).name;
  const own = name.toLowerCase().startsWith(title.toLowerCase()) ? title.length : 0;
  const flag = name.slice(own).match(/[\s._-]+\(?(?:sdh|cc|HI|SDH|CC)\)?$/);
  const stem = flag ? name.slice(0, own + flag.index) : name;
  return path.join(dir, `${stem}.${code}${flag ? ".sdh" : ""}${ext}`);
}

/** Rename files that belong together (one, or an .idx and its .sub), never over another file: [{ from, to }]. */
export async function renameTagged(video, files, code) {
  const renames = files.map(from => ({ from, to: taggedName(video, from, code) }));
  for (const { to } of renames) {
    if (await fs.lstat(to).catch(() => null)) throw Object.assign(new Error(`There is already a ${path.basename(to)}`), { code: "EEXIST" });
  }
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
