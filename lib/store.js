import fs from "node:fs/promises";
import path from "node:path";

/**
 * A JSON file kept in memory and written atomically (temp file + rename) after
 * every change, so killing the server never leaves a half-written file and
 * nothing already saved is lost.
 */
export class JsonStore {
  constructor(file, initial) {
    this.file = file;
    this.initial = initial;
    this.data = structuredClone(initial);
    this.saving = null;
    this.dirty = false;
  }

  async load() {
    try {
      this.data = JSON.parse(await fs.readFile(this.file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.data = structuredClone(this.initial);
    }
    return this;
  }

  async #write() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2));
    await fs.rename(tmp, this.file);
  }

  /** Persist now; concurrent calls coalesce into at most one extra write. */
  save() {
    if (this.saving) {
      this.dirty = true;
      return this.saving;
    }

    this.saving = (async () => {
      try {
        do {
          this.dirty = false;
          await this.#write();
        } while (this.dirty);
      } finally {
        this.saving = null;
      }
    })();

    return this.saving;
  }

  /**
   * Persist within `delay` ms, so a burst of changes costs one write. Call
   * flush() when the burst is over.
   */
  saveSoon(delay = 2000) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.save().catch(error => console.error(`Saving ${this.file} failed: ${error.message}`));
    }, delay);
  }

  /** Write any change still waiting from saveSoon(). */
  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.save();
  }

  async clear() {
    this.data = structuredClone(this.initial);
    await fs.rm(this.file, { force: true });
  }
}
