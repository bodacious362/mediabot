// The daemon: runs the queue's jobs one at a time, in the background of the server.
import { LimitError } from "./limits.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RETRY_AFTER = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 12 * HOUR]; // then it has failed
const IDLE = 30_000; // how often to look for jobs that have come due

export class Daemon {
  #types = new Map();
  #nightly = []; // { type, hour }
  #current = null; // { job, controller, finished }
  #timer = null;
  #started = false;

  constructor({ queue, limits }) {
    Object.assign(this, { queue, limits });
  }

  /**
   * A kind of job. `run(job, { signal, progress })` does it and returns the job's new
   * values ({ state, result, … }), or null when the job is no longer needed.
   * `provider` is the download service it uses; `ready()` whether that is set up.
   * `held(job)` says whether a job has to wait for now.
   * With `nightly` (an hour, 0–23) the job is also run every night.
   */
  register({ type, run, provider = null, ready = () => true, held = () => false, nightly = null, priority = 5 }) {
    this.#types.set(type, { run, provider, ready, held });
    if (nightly !== null) this.#nightly.push({ type, hour: nightly, priority });
  }

  get running() {
    return this.#started;
  }

  get current() {
    return this.#current?.job || null;
  }

  start() {
    this.#started = true;
    this.limits.forgetTemporary();
    this.wake();
  }

  /** Stop what is running (it starts over next time) and save the queue. */
  async stop({ wait = 20_000 } = {}) {
    this.#started = false;
    clearTimeout(this.#timer);
    const current = this.#current;
    if (current) {
      current.controller.abort();
      await Promise.race([current.finished, new Promise(resolve => setTimeout(resolve, wait).unref())]);
    }
    await this.queue.flush();
  }

  pause(paused) {
    this.queue.data.paused = paused;
    this.queue.changed();
    if (paused) this.#current?.controller.abort();
    else this.wake();
  }

  /** Look for something to do now. */
  wake() {
    if (!this.#started) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tick(), 0);
  }

  #usable = job => {
    const type = this.#types.get(job.type);
    return Boolean(type) && type.ready() && !type.held(job) && !(type.provider && this.limits.blocked(type.provider));
  };

  #scheduleNightly() {
    for (const { type, hour, priority } of this.#nightly) {
      const due = new Date();
      due.setHours(hour, 0, 0, 0);
      if (due > new Date()) due.setDate(due.getDate() - 1);
      const job = this.queue.find(type, "nightly") || this.queue.add({ type, key: "nightly", priority });
      if (job.state !== "running" && job.state !== "waiting" && (job.startedAt || 0) < due.getTime()) this.requeue(job);
    }
  }

  /** Run a job again as if it were new. */
  requeue(job) {
    this.queue.update(job, { state: "waiting", attempts: 0, nextAt: 0, error: null });
    this.wake();
  }

  async #tick() {
    if (!this.#started || this.#current) return;
    let again = IDLE;
    try {
      if (!this.queue.data.paused) {
        this.#scheduleNightly();
        const job = this.queue.next(this.#usable);
        if (job) {
          await this.#run(job);
          again = 0;
        }
      }
    } catch (error) {
      console.error(`[daemon] ${error.stack}`);
    }
    if (!this.#started) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tick(), again);
  }

  async #run(job) {
    const controller = new AbortController();
    const { signal } = controller;
    const { run } = this.#types.get(job.type);
    let finish;
    this.#current = { job, controller, finished: new Promise(resolve => (finish = resolve)) };
    this.queue.update(job, { state: "running", startedAt: Date.now(), error: null });
    try {
      const values = await run(job, { signal, progress: text => (job.progress = text) });
      if (values) this.queue.update(job, { attempts: 0, ...values });
      else this.queue.remove(job.id);
    } catch (error) {
      if (signal.aborted) this.queue.update(job, { state: "waiting" });
      else if (error instanceof LimitError) {
        this.limits.block(error);
        console.log(`[daemon] ${error.provider} paused until ${new Date(error.until).toISOString()}: ${error.message}`);
        // When the service isn't working, this job may be the reason: others get a turn first.
        if (error.kind === "down") this.#retryLater(job, error);
        else this.queue.update(job, { state: "waiting" });
      } else {
        console.warn(`[daemon] ${job.type} ${job.key}: ${error.message}`);
        this.#retryLater(job, error);
      }
    } finally {
      delete job.progress;
      this.#current = null;
      finish();
    }
  }

  #retryLater(job, error) {
    const attempts = job.attempts + 1;
    const delay = RETRY_AFTER[attempts - 1];
    this.queue.update(job, {
      attempts,
      error: error.message,
      ...(delay ? { state: "waiting", nextAt: Date.now() + delay } : { state: "failed" })
    });
  }
}
