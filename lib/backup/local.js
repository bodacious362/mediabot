// The local side of a copy: a folder on the media drive or on a USB drive.
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { CHECKPOINT, resumeAt } from "./partial.js";
import { walkTree } from "./walk.js";

export const TEMP_DIR = ".supercopy-tmp";
const READ_CHUNK = 1024 * 1024;

const kindOf = stat => (stat.isFile() ? "file" : stat.isDirectory() ? "dir" : "other");

export class LocalFolder {
  /**
   * @param {string} root
   * @param {object} [options]
   * @param {boolean} [options.fat]  on a FAT/exFAT drive, which can't store every name
   * @param {() => Promise<void>} [options.guard]  throws when the folder must not be written, e.g. its drive is gone
   * @param {() => Promise<number|null>} [options.free]  free bytes
   * @param {string} [options.place]  the drive it is on: folders with the same one share its free space
   * @param {boolean} [options.isDriveRoot]  it is a whole drive
   */
  constructor(root, { fat = false, guard, free, place = root, isDriveRoot = false } = {}) {
    this.root = root;
    this.fat = fat;
    this.place = place;
    this.isDriveRoot = isDriveRoot;
    this.guard = guard;
    this.free = free ?? (async () => null);
    this.caseInsensitive = fat || process.platform === "win32" || process.platform === "darwin";
    this.windowsNames = process.platform === "win32";
    this.temp = path.join(root, TEMP_DIR);
    this.written = new Map(); // partial files of this run → how much of them is good
  }

  full(rel) {
    return rel ? path.join(this.root, ...rel.split("/")) : this.root;
  }

  async #readDir(rel) {
    const dir = this.full(rel);
    const names = await fs.readdir(dir);
    const entries = await Promise.all(names.map(async name => {
      try {
        const stat = await fs.lstat(path.join(dir, name));
        return { name, kind: kindOf(stat), size: stat.size, mtime: stat.mtimeMs / 1000 };
      } catch (error) {
        if (error.code === "ENOENT") return null; // deleted meanwhile
        throw error;
      }
    }));
    return entries.filter(Boolean);
  }

  /** `optional`: a folder that doesn't exist is an empty one. */
  async walk({ optional = false, ...options } = {}) {
    try {
      return await walkTree(rel => this.#readDir(rel), options);
    } catch (error) {
      if (optional && error.code === "ENOENT") return { tree: new Map(), errors: [] };
      throw error;
    }
  }

  /** Open a file for reading: { size, mtime, read(from), close }. */
  async open(rel) {
    const handle = await fs.open(this.full(rel), "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("no longer a regular file");
      let stream;
      return {
        size: stat.size,
        mtime: stat.mtimeMs / 1000,
        read: from => (stream = createReadStream("", { fd: handle, start: from, highWaterMark: READ_CHUNK, autoClose: false })),
        close: async () => {
          stream?.destroy();
          await handle.close();
        }
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** The half-copied files that are there: { name, size, mtime }. */
  async partials() {
    const names = await fs.readdir(this.temp).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return Promise.all(names.map(async name => {
      const stat = await fs.lstat(path.join(this.temp, name));
      return { name, size: stat.size, mtime: stat.mtimeMs / 1000 };
    }));
  }

  /** Where to go on with a half-copied file of `size` bytes; 0 when there is none. `flushed`: see partial.js. */
  async resumeAt(part, size, flushed) {
    const stat = await fs.stat(path.join(this.temp, part)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return stat ? resumeAt(stat.size, size, this.written.get(part), flushed) : 0;
  }

  /** Get ready for writing; `isStale` tells which half-copied files to delete. */
  async prepare(isStale) {
    await this.guard?.();
    await fs.mkdir(this.temp, { recursive: true });
    for (const part of await this.partials()) {
      if (isStale(part)) await fs.rm(path.join(this.temp, part.name), { recursive: true, force: true });
    }
  }

  /** Half-copied files stay, for the next run. */
  async cleanup() {
    await fs.rmdir(this.temp).catch(error => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    });
  }

  async mkdir(rel) {
    await fs.mkdir(this.full(rel), { recursive: true });
  }

  /**
   * Write a file: to a temporary one first, so that a half-written file never has the real name.
   * `chunks` throws when it can't give exactly the file.
   * @param {string} options.part  the temporary file's name
   * @param {number} [options.from]  it already has this much, and `chunks` is the rest
   * @param {boolean} [options.keep]  keep it when this fails, to go on with later
   * @param {(bytes: number) => void} [options.onFlushed]  told how much is safely on the disk
   */
  async put(rel, chunks, { mtime, part, from = 0, keep = false, onFlushed }) {
    const temp = path.join(this.temp, part);
    const handle = await fs.open(temp, from ? "r+" : "w");
    let position = from;
    let kept = false;
    try {
      let flushed = Promise.resolve();
      let nextFlush = from + CHECKPOINT;
      try {
        for await (const chunk of chunks) {
          for (let at = 0; at < chunk.length;) {
            const { bytesWritten } = await handle.write(chunk, at, chunk.length - at, position);
            at += bytesWritten;
            position += bytesWritten;
          }
          if (position < nextFlush) continue;
          await flushed;
          const end = position;
          flushed = handle.datasync().then(() => onFlushed?.(end));
          flushed.catch(() => {}); // reported by the next await
          nextFlush = position + CHECKPOINT;
        }
        await flushed;
        await handle.sync();
        kept = keep; // from here on, only the renaming is left to do again
        if (kept) this.written.set(part, position);
        onFlushed?.(position);
      } catch (error) {
        if (keep) {
          kept = await flushed.then(() => handle.sync()).then(() => true, () => false);
          if (kept) {
            this.written.set(part, position);
            onFlushed?.(position);
          }
        }
        throw error;
      } finally {
        await handle.close();
      }
      if (mtime) await fs.utimes(temp, mtime, mtime).catch(() => {});
      const target = this.full(rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(temp, target);
    } catch (error) {
      if (!kept) await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async setTime(rel, mtime) {
    if (mtime) await fs.utimes(this.full(rel), mtime, mtime);
  }

  /** Delete a file or an empty folder. */
  async remove(rel, isDir) {
    try {
      await (isDir ? fs.rmdir(this.full(rel)) : fs.unlink(this.full(rel)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async recover() {}
}
