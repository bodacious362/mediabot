// The daemon's jobs, saved in data/queue.json so they survive a restart.
import crypto from "node:crypto";
import { JsonStore } from "../store.js";

// Job states:
//   waiting   - to be run, at nextAt or later
//   running   - being run now
//   done      - finished
//   review    - finished, but someone should look at the result
//   failed    - gave up after several errors
//   dismissed - the user doesn't want it
/** Sorts jobs by which goes first: those asked for by hand (`manual`), then by priority (lowest first), then the oldest. */
export const byTurn = (a, b) =>
  Number(Boolean(b.manual)) - Number(Boolean(a.manual)) || a.priority - b.priority || a.createdAt - b.createdAt;

export class JobQueue {
  #store;

  constructor(file) {
    this.#store = new JsonStore(file, { paused: false, limits: {}, jobs: {} });
  }

  get data() {
    return this.#store.data;
  }

  get jobs() {
    return Object.values(this.data.jobs);
  }

  async load() {
    await this.#store.load();
    // Cut short by a restart: they start over.
    for (const job of this.jobs) if (job.state === "running") job.state = "waiting";
    return this;
  }

  changed() {
    this.#store.saveSoon(500);
  }

  flush() {
    return this.#store.flush();
  }

  get(id) {
    return Object.hasOwn(this.data.jobs, id) ? this.data.jobs[id] : null;
  }

  find(type, key) {
    return this.get(JobQueue.id(type, key));
  }

  static id(type, key) {
    return crypto.createHash("sha1").update(`${type}|${key}`).digest("hex").slice(0, 16);
  }

  /** Add a job; one that is already there keeps its state and gets the new details. */
  add({ type, key, payload = {}, priority = 5 }) {
    const id = JobQueue.id(type, key);
    const old = this.get(id);
    if (old) {
      if (old.state !== "running") Object.assign(old, { payload, priority });
    } else {
      const now = Date.now();
      this.data.jobs[id] = { id, type, key, payload, priority, state: "waiting", attempts: 0, nextAt: 0, createdAt: now, updatedAt: now };
    }
    this.changed();
    return this.get(id);
  }

  update(job, values) {
    Object.assign(job, values, { updatedAt: Date.now() });
    this.changed();
  }

  remove(id) {
    delete this.data.jobs[id];
    this.changed();
  }

  /** The next job to run: the most important one that is due and that `usable` allows. */
  next(usable, now = Date.now()) {
    let best = null;
    for (const job of this.jobs) {
      if (job.state !== "waiting" || job.nextAt > now || !usable(job)) continue;
      if (!best || byTurn(job, best) < 0) best = job;
    }
    return best;
  }
}
