// Puts other text in a subtitle file's place.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const sha1 = data => crypto.createHash("sha1").update(data).digest("hex");

/** Replace `file`, which holds `before`, by `text`; what it was is kept in `dir`/before-sync. */
export async function replaceSubtitle(file, before, text, dir) {
  const kept = path.join(dir, "before-sync");
  await fs.mkdir(kept, { recursive: true });
  await fs.writeFile(path.join(kept, `${sha1(before).slice(0, 12)} ${path.basename(file).slice(-200)}`), before);
  const tmp = path.join(path.dirname(file), `.${sha1(file).slice(0, 12)}.subtitle.tmp`);
  try {
    await fs.writeFile(tmp, text);
    await fs.chmod(tmp, (await fs.stat(file)).mode).catch(() => {});
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
