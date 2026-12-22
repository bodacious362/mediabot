// status.yaml: how far each half-copied file is, so that the next run can go on right there.
// Only a help: without it, or when it is wrong about a file, a run goes by the half-copied file itself.
import fs from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";

const SAVE_INTERVAL_MS = 2000;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const HEADER = "# Half-copied files of the backups, and how much of each is safely on the destination's disk.\n# Written by mediabot while it copies.\n";

const keyOf = (destination, part) => `${destination}\n${part}`;

export class CopyStatus {
  #entries = new Map();
  #saving = Promise.resolve();
  #savedAt = 0;

  constructor(file) {
    this.file = file;
  }

  async load() {
    try {
      const found = parse(await fs.readFile(this.file, "utf8"))?.incomplete;
      for (const entry of Array.isArray(found) ? found : []) {
        if (!entry?.part || !Number.isSafeInteger(entry.done) || entry.done < 0) continue;
        if (!(Date.now() - Date.parse(entry.updated) < MAX_AGE_MS)) continue;
        this.#entries.set(keyOf(entry.destination, entry.part), entry);
      }
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`[backup] ${this.file} is ignored: ${error.message}`);
    }
    return this;
  }

  /** Bytes of a half-copied file that are safely on the disk, or undefined. */
  done(destination, part) {
    return this.#entries.get(keyOf(destination, part))?.done;
  }

  /** A copy starts, or goes on, at `done`. */
  start({ job, file, destination, part, size, done }) {
    this.#entries.set(keyOf(destination, part), { job, file, destination, size, done, percent: 0, updated: "", part });
    this.update(destination, part, done);
    return this.save();
  }

  /** Saved every now and then: an older, lower number does no harm. */
  update(destination, part, done) {
    const entry = this.#entries.get(keyOf(destination, part));
    if (!entry) return;
    Object.assign(entry, { done, percent: Math.floor((done / entry.size) * 100), updated: new Date().toISOString() });
    if (Date.now() - this.#savedAt >= SAVE_INTERVAL_MS) this.save();
  }

  remove(destination, part) {
    return this.#entries.delete(keyOf(destination, part)) ? this.save() : undefined;
  }

  /** Forget a job's files that are no longer to be copied. */
  prune(job, destination, wanted) {
    let changed = false;
    for (const [key, entry] of this.#entries) {
      if (entry.job === job && entry.destination === destination && !wanted.has(entry.part)) changed = this.#entries.delete(key);
    }
    return changed ? this.save() : undefined;
  }

  /** Never fails: a backup doesn't stop for this. */
  save() {
    this.#savedAt = Date.now();
    this.#saving = this.#saving.then(async () => {
      const text = HEADER + stringify({ incomplete: [...this.#entries.values()] }, { lineWidth: 0 });
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, text);
      await fs.rename(`${this.file}.tmp`, this.file);
    }).catch(error => console.warn(`[backup] saving ${this.file}: ${error.message}`));
    return this.#saving;
  }
}
