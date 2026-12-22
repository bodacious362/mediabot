// Half-copied files. They are kept in TEMP_DIR at the destination, so that a copy that was interrupted
// (a lost connection, a stop, a crash) goes on where it was: in the same run or in a later one.
import { createHash } from "node:crypto";

/** Smaller files just start over. */
export const RESUME_MIN = 1024 * 1024;
/** How often a file being written is flushed to the disk. */
export const CHECKPOINT = 8 * 1024 * 1024;
// After a crash, the end of a file may have its size but not its content. Flushing goes on in the background
// while the next part is written, so up to two parts (and a bit) may be missing.
const REWIND = 3 * CHECKPOINT;
// Of jobs that no longer exist.
const MAX_AGE_SEC = 30 * 24 * 3600;

const hash = (text, length) => createHash("sha256").update(text).digest("hex").slice(0, length);
const jobPrefix = job => `${hash(job, 8)}-`;

/** The name of a half-copied file. A source file that changed gets another one, so two versions are never mixed. */
export function partName(job, dest, { size, mtime }) {
  return `${jobPrefix(job)}${hash(`${dest}\0${size}\0${Math.floor(mtime || 0)}`, 32)}`;
}

/**
 * Which files in TEMP_DIR to delete before a job starts.
 * @param {Set<string>|null} wanted  the job's partial files that are still of use; null: not known, keep them all
 */
export function staleParts(job, wanted) {
  return ({ name, mtime }) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{32}$/.test(name)) return true;
    if (!wanted || wanted.has(name)) return false;
    return name.startsWith(jobPrefix(job)) || mtime < Date.now() / 1000 - MAX_AGE_SEC;
  };
}

/**
 * Where to go on with a half-copied file.
 * @param {number} length  what there is of it
 * @param {number} size  of the whole file
 * @param {number} [written]  how much is known to be good, when this run wrote it
 * @param {number} [flushed]  how much is on the disk, according to status.yaml
 */
export function resumeAt(length, size, written, flushed = 0) {
  if (size < RESUME_MIN || length > size) return 0;
  if (written !== undefined) return Math.min(length, written);
  // More than there is: it is about another file, say on another drive that was mounted there.
  return Math.max(0, length - REWIND, flushed <= length ? flushed : 0);
}
