// Find the video files to rename under an input folder.
import fs from "node:fs/promises";
import path from "node:path";

export const VIDEO_EXTENSIONS = new Set(
  "3gp asf avi divx flv m2ts m4v mkv mov mp4 mpe mpeg mpg mts ogm ogv rm rmvb ts vob webm wmv xvid".split(" ")
);

// Samples, trailers and extras (only small files count, like FileBot's clutter filter).
const CLUTTER_NAME = /(?<![a-z0-9])(sample|trailer|featurette|behind.the.scenes|deleted.scenes)(?![a-z0-9])/i;
const CLUTTER_FOLDER = /^(samples?|trailers?|extras|featurettes|interviews|scenes|shorts|behind.the.scenes|deleted.scenes)$/i;
const CLUTTER_MAX_SIZE = 150_000_000;
const SKIP_FOLDER = /^(\.|@eaDir$|#recycle$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$)/i;

export function isVideo(file) {
  return VIDEO_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase());
}

export async function isClutter(file, size) {
  if (size >= CLUTTER_MAX_SIZE) return false;
  return CLUTTER_NAME.test(path.basename(file)) || CLUTTER_FOLDER.test(path.basename(path.dirname(file)));
}

/** Video files under `input` (or `input` itself if it is a file), sorted by path. */
export async function listVideoFiles(input, { recursive = true, signal } = {}) {
  const out = [];
  const seen = new Set(); // real paths of folders, to survive symlink loops

  const visit = async (dir, depth) => {
    signal?.throwIfAborted();
    const real = await fs.realpath(dir).catch(() => dir);
    if (seen.has(real)) return;
    seen.add(real);

    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      return; // unreadable folder
    }

    for (const name of names.sort()) {
      const full = path.join(dir, name);
      const stat = await fs.stat(full).catch(() => null); // follows symlinks
      if (!stat) continue;
      if (stat.isDirectory()) {
        if (recursive && !SKIP_FOLDER.test(name)) await visit(full, depth + 1);
      } else if (stat.isFile() && isVideo(name) && !name.startsWith(".") && !(await isClutter(full, stat.size))) {
        out.push(full);
      }
    }
  };

  const root = path.resolve(input);
  const stat = await fs.stat(root);
  if (stat.isFile()) return isVideo(root) ? [root] : [];
  await visit(root, 0);
  return out.sort();
}
