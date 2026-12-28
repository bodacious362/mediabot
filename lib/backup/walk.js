// Lists a whole folder tree, several folders at a time.

const PARALLEL = 8;
// A folder that doesn't answer for this long is given up on, so that a stalled connection doesn't hang the scan.
const READ_TIMEOUT_MS = 120_000;

/** `promise`, or a timeout error if it doesn't settle within `ms`. */
function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`no answer after ${Math.round(ms / 1000)} s`);
      error.code = "ETIMEDOUT";
      reject(error);
    }, ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * @param {(rel: string) => Promise<{ name, kind, size, mtime }[]>} readDir  lists one folder ("" is the root); links aren't followed
 * @param {(rel: string, isDir: boolean) => boolean} excluded
 * @param {number} [readTimeout]  ms to wait for one folder's listing before it counts as unreadable
 * @returns {Promise<{ tree: Map, errors: string[] }>}  errors: folders that couldn't be read. A root that can't be read throws.
 */
export async function walkTree(readDir, { excluded = () => false, signal, onCount, readTimeout = READ_TIMEOUT_MS } = {}) {
  const read = rel => withTimeout(readDir(rel), readTimeout);
  const tree = new Map();
  const errors = [];
  const queue = [];
  let count = 0;

  const add = (dir, entries) => {
    for (const { name, kind, size, mtime } of entries) {
      if (name === "." || name === "..") continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (excluded(rel, kind === "dir")) continue;
      tree.set(rel, { kind, size: kind === "file" ? size : 0, mtime });
      if (kind === "dir") queue.push(rel);
    }
    count += entries.length;
    onCount?.(count);
  };

  signal?.throwIfAborted();
  add("", await read(""));

  await new Promise((resolve, reject) => {
    let active = 0;
    const next = () => {
      if (signal?.aborted) return reject(signal.reason);
      if (!queue.length && !active) return resolve();
      while (queue.length && active < PARALLEL) {
        const rel = queue.pop();
        active += 1;
        read(rel)
          .then(entries => add(rel, entries), error => errors.push(`${rel}: ${error.message}`))
          .then(() => {
            active -= 1;
            next();
          })
          .catch(reject);
      }
    };
    next();
  });
  return { tree, errors };
}
