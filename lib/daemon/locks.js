// Keeps two operations from changing the same folder at once: the daemon's jobs
// and whatever is done in the browser. A lock on a folder covers everything in it.
import path from "node:path";

export class BusyError extends Error {
  constructor(label) {
    super(`${label} is running. Wait for it to finish.`);
    this.name = "BusyError";
  }
}

const within = (a, b) => a === b || a.startsWith(b === path.sep ? b : b + path.sep);
const overlap = (a, b) => within(a, b) || within(b, a);

export class PathLocks {
  #held = new Set(); // { paths, label, long }
  #waiting = new Set(); // called whenever a lock is let go

  #blocker(paths) {
    for (const lock of this.#held) {
      if (lock.paths.some(a => paths.some(b => overlap(a, b)))) return lock;
    }
    return null;
  }

  /**
   * Lock some folders; resolves to a function that lets them go. Waits (up to
   * `timeout` ms) for whoever has them, but not for a `long` operation, unless `patient`.
   */
  async acquire(paths, label, { long = false, patient = false, timeout = 120_000, signal } = {}) {
    const wanted = paths.map(p => path.resolve(p));
    const deadline = Date.now() + timeout;
    for (;;) {
      signal?.throwIfAborted();
      const blocker = this.#blocker(wanted);
      if (!blocker) break;
      const left = deadline - Date.now();
      if (!patient && (blocker.long || left <= 0)) throw new BusyError(blocker.label);
      await this.#released(patient ? null : left, signal);
    }
    const lock = { paths: wanted, label, long };
    this.#held.add(lock);
    return () => {
      if (!this.#held.delete(lock)) return;
      for (const wake of [...this.#waiting]) wake();
    };
  }

  /** Resolves when some lock is let go, after `ms`, or when aborted. */
  #released(ms, signal) {
    return new Promise(resolve => {
      const timer = ms == null ? null : setTimeout(done, ms);
      const waiting = this.#waiting;
      function done() {
        clearTimeout(timer);
        waiting.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      }
      waiting.add(done);
      signal?.addEventListener("abort", done);
    });
  }
}
