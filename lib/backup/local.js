// The local side of a copy: a folder on the media drive or on a USB drive.
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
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
    this.parts = 0;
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

  /** Open a file for reading: { size, chunks, close }. */
  async open(rel) {
    const handle = await fs.open(this.full(rel), "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("no longer a regular file");
      const stream = createReadStream("", { fd: handle, highWaterMark: READ_CHUNK, autoClose: false });
      return {
        size: stat.size,
        chunks: stream,
        close: async () => {
          stream.destroy();
          await handle.close();
        }
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** Get ready for writing. */
  async prepare() {
    await this.guard?.();
    await fs.mkdir(this.root, { recursive: true });
    await fs.rm(this.temp, { recursive: true, force: true }); // left by an interrupted run
    await fs.mkdir(this.temp);
  }

  async cleanup() {
    await fs.rm(this.temp, { recursive: true, force: true });
  }

  async mkdir(rel) {
    await fs.mkdir(this.full(rel), { recursive: true });
  }

  /**
   * Write a file: to a temporary one first, so that a half-written file never has the real name.
   * `chunks` throws when it can't give exactly the file.
   */
  async put(rel, chunks, { mtime } = {}) {
    const temp = path.join(this.temp, `part-${++this.parts}`);
    const handle = await fs.open(temp, "w");
    try {
      try {
        for await (const chunk of chunks) {
          for (let at = 0; at < chunk.length;) at += (await handle.write(chunk, at)).bytesWritten;
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (mtime) await fs.utimes(temp, mtime, mtime).catch(() => {});
      const target = this.full(rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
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
