// The fitted versions of subtitles, kept in data/subtitles/fitted while someone should compare
// them with the unmodified ones; made when asked for, if they weren't kept.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { syncSubtitle } from "./sync.js";

export function fittedVersions({ dir, sync = syncSubtitle }) {
  const making = new Map(); // key -> promise of the file, so that it is made only once
  const fileOf = key => path.join(dir, "fitted", `${key}.srt`);

  /** Fit a subtitle to a video, without changing it: { synced, text }. */
  async function fit(video, file, { signal } = {}) {
    await fs.mkdir(dir, { recursive: true });
    const out = path.join(dir, `${crypto.randomUUID()}.fitted.srt`);
    try {
      const synced = await sync(video, file, out, { signal });
      return { synced, text: await fs.readFile(out, "utf8") };
    } finally {
      await fs.rm(out, { force: true });
    }
  }

  async function keep(key, text) {
    const file = fileOf(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.tmp`, text);
    await fs.rename(`${file}.tmp`, file);
    return file;
  }

  /** The file with the fitted version; `key` has to be another one when the video or the subtitle is. */
  async function get(key, video, file) {
    if (await fs.stat(fileOf(key)).catch(() => null)) return fileOf(key);
    if (!making.has(key)) {
      making.set(key, fit(video, file).then(({ text }) => keep(key, text)).finally(() => making.delete(key)));
    }
    return making.get(key);
  }

  const drop = key => fs.rm(fileOf(key), { force: true });

  return { fit, keep, get, drop };
}
