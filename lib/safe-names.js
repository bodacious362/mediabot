// Names that work everywhere: Windows (and sync tools such as Syncthing, which
// refuse names Windows can't store), exFAT/FAT drives, macOS and Linux.
// Names made by the naming convention already are (format.js); this is for the
// files that move as they are: leftovers, other videos, a folder moved whole.
import fs from "node:fs/promises";
import path from "node:path";

const ILLEGAL = /[\\/*?"<>|]|\p{Cc}/gu;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** One file or folder name made safe: "What Was It About?.mkv" → "What Was It About.mkv". */
export function safeName(name) {
  let out = String(name)
    .replace(/(?<=\d):(?=\d)/g, ".") // "10:30" → "10.30"
    .replace(/\s*:\s*/g, " - ") // "Title: Sub" → "Title - Sub"
    .replace(ILLEGAL, "")
    .replace(/\s+/g, " ")
    .trim();
  // Windows drops a trailing dot or space, of the whole name and before the extension.
  const ext = path.extname(out);
  const stem = out.slice(0, out.length - ext.length).replace(/[. ]+$/, "");
  out = (stem && ext ? stem + ext : stem || ext).replace(/[. ]+$/, "");
  if (RESERVED.test(out)) out = `_${out}`;
  return out && out !== "." && out !== ".." ? out : "_";
}

/** A relative path ("Season 2/What?.mkv") with every part made safe. */
export function safeRelative(rel) {
  return rel.split(/[\\/]/).map(safeName).join(path.sep);
}

/**
 * Rename everything under `dir` (not `dir` itself) whose name isn't safe.
 * Never overwrites: a name that is taken stays as it was and is in `skipped`.
 * Returns { renamed, skipped }, relative to `dir`.
 */
export async function sanitizeTree(dir, base = dir) {
  const renamed = [];
  const skipped = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    let full = path.join(dir, entry.name);
    const name = safeName(entry.name);
    if (name !== entry.name) {
      const target = path.join(dir, name);
      if (await fs.lstat(target).then(() => true, () => false)) {
        skipped.push(`${path.relative(base, full)}: ${name} already exists, left as it is`);
      } else {
        await fs.rename(full, target);
        renamed.push(`${path.relative(base, full)} → ${name}`);
        full = target;
      }
    }
    if (entry.isDirectory()) {
      const inner = await sanitizeTree(full, base);
      renamed.push(...inner.renamed);
      skipped.push(...inner.skipped);
    }
  }
  return { renamed, skipped };
}
