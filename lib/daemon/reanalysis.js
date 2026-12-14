// Runs Re-Analyse in the background of the server: the page only starts it and looks how it is
// going. What is left to do and what was found are saved, so a run goes on after a restart.
//
// It doesn't go through the job queue: it was asked for by hand, so it shouldn't wait for the
// nightly scan, or for downloads that are paused.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { JsonStore } from "../store.js";

const THREADS = 3;
const SAVE_EVERY = 5000; // ms; what was done since is done again after a crash

const pathOf = t => path.join(t.dir, t.folder);

export class Reanalysis {
  #store;
  #keep;
  #analyse;
  #titlesOf;
  #active = null; // { controller, finished }
  #starting = false;
  #single = new Map(); // title path -> { controller, finished }: those done on their own, outside a run
  // For the page, to get only what is new: every result has a number, higher than those before it.
  #boot = crypto.randomUUID();
  #version = 0; // goes up when results were taken away
  #seq = 0;
  #seqs = new Map(); // title path -> number
  #rows = new Map(); // title path -> its Review row after the analysis; not saved, it is soon out of date

  /**
   * @param {string} options.file        where it is saved
   * @param {boolean} options.keep       false: don't read or write that file (another server may be using it)
   * @param {Function} options.titlesOf  the titles of a library ("movies", "tv" or "all"): [{ dir, folder, kind, library }]
   * @param {Function} options.analyse   (title, options, signal) -> { row, ...result }
   */
  constructor({ file, keep, titlesOf, analyse }) {
    this.#store = new JsonStore(file, { run: null, pending: [], results: {} });
    this.#keep = keep;
    this.#titlesOf = titlesOf;
    this.#analyse = analyse;
  }

  get #data() {
    return this.#store.data;
  }

  get running() {
    return this.#data.run?.state === "running";
  }

  /** { id, library, options, state (running, stopped or done), done, total, startedAt, finishedAt }, or null when there never was one. */
  get run() {
    return this.#data.run;
  }

  async load() {
    if (!this.#keep) return this;
    try {
      await this.#store.load();
    } catch (error) {
      console.warn(`[reanalyse] could not read the last run: ${error.message}`);
    }
    for (const title of Object.keys(this.#data.results)) this.#seqs.set(title, ++this.#seq);
    return this;
  }

  #changed() {
    if (this.#keep) this.#store.saveSoon(SAVE_EVERY);
  }

  async #save() {
    if (this.#keep) await this.#store.flush().catch(error => console.error(`[reanalyse] could not save: ${error.message}`));
  }

  #remove(titles) {
    for (const title of titles) {
      delete this.#data.results[title];
      this.#seqs.delete(title);
      this.#rows.delete(title);
    }
    if (titles.length) this.#version += 1;
  }

  #inLibrary = library => Object.keys(this.#data.results).filter(p => library === "all" || this.#data.results[p].library === library);

  /** Start a run; its results take the place of those there were of that library. */
  async start(library, options) {
    if (this.running || this.#starting) throw new Error("Re-Analyse is running already");
    this.#starting = true;
    try {
      const pending = await this.#titlesOf(library);
      if (!pending.length) throw new Error("Nothing to re-analyse: there are no titles");
      this.#remove(this.#inLibrary(library));
      this.#data.pending = pending;
      this.#data.run = {
        id: crypto.randomUUID(), library, options, state: "running", done: 0, total: pending.length, startedAt: Date.now(), finishedAt: null
      };
      await this.#save();
    } finally {
      this.#starting = false;
    }
    this.#go();
  }

  /** Do one title now, outside a run: { result, row }. Its result takes the place of the one there was. */
  async analyseOne(title, options) {
    const key = pathOf(title);
    if (this.#single.has(key)) throw new Error("This title is being re-analysed already");
    if (this.running && this.#data.pending.some(t => pathOf(t) === key)) {
      throw new Error("Re-Analyse of the library is running, and will get to this title");
    }
    const controller = new AbortController();
    const work = this.#analyse(title, options, controller.signal);
    this.#single.set(key, { controller, finished: work.catch(() => {}) });
    try {
      const { row, ...result } = await work;
      this.#add(title, { row, ...result });
      this.#changed();
      return { result, row };
    } finally {
      this.#single.delete(key);
    }
  }

  /** Go on with a run that a restart cut short. */
  resume() {
    if (!this.running || this.#active) return;
    console.log(`[reanalyse] going on: ${this.#data.run.done} of ${this.#data.run.total} titles were done`);
    this.#go();
  }

  #go() {
    const controller = new AbortController();
    this.#active = { controller, finished: this.#work(controller.signal) };
  }

  async #work(signal) {
    const { run } = this.#data;
    const queue = [...this.#data.pending];
    const worker = async () => {
      while (queue.length && !signal.aborted) {
        const title = queue.shift();
        const result = await this.#one(title, run.options, signal);
        if (signal.aborted) return; // not finished: it stays in pending
        if (result) this.#add(title, result);
        this.#data.pending = this.#data.pending.filter(t => t !== title);
        run.done += 1;
        this.#changed();
      }
    };
    await Promise.all(Array.from({ length: THREADS }, worker));
    this.#active = null;
    if (signal.aborted) return;
    Object.assign(run, { state: "done", finishedAt: Date.now() });
    await this.#save();
  }

  /** One title's result; null when it is no longer there. */
  async #one(title, options, signal) {
    try {
      await this.#single.get(pathOf(title))?.finished; // not twice at the same time
      return await this.#analyse(title, options, signal);
    } catch (error) {
      if (signal.aborted) return null;
      const gone = await fs.lstat(pathOf(title)).then(() => false, e => e.code === "ENOENT");
      // Moved or deleted meanwhile; with nothing at all in the library, its drive is gone instead.
      if (gone && (await fs.readdir(title.dir).catch(() => [])).length) return null;
      return { verdict: "error", error: error.message };
    }
  }

  #add(title, { row, ...result }) {
    const key = pathOf(title);
    this.#data.results[key] = { library: title.library, result };
    this.#seqs.set(key, ++this.#seq);
    if (row) this.#rows.set(key, row);
    else this.#rows.delete(key);
  }

  /** Stop the run; what was found so far stays. */
  async stop() {
    if (!this.running) return;
    const active = this.#active;
    Object.assign(this.#data.run, { state: "stopped", finishedAt: Date.now() });
    active?.controller.abort();
    await active?.finished;
    this.#data.pending = [];
    await this.#save();
  }

  /** The server stops: leave the run as it is, to go on with it next time. */
  async shutdown({ wait = 10_000 } = {}) {
    const active = this.#active;
    const all = [...(active ? [active] : []), ...this.#single.values()];
    if (all.length) {
      for (const { controller } of all) controller.abort();
      await Promise.race([Promise.all(all.map(a => a.finished)), new Promise(resolve => setTimeout(resolve, wait).unref())]);
    }
    if (active || this.#store.timer) await this.#save();
  }

  /** Throw a library's results away. */
  async clear(library) {
    if (this.running) throw new Error("Re-Analyse is running. Wait for it to finish, or stop it.");
    this.#remove(this.#inLibrary(library));
    await this.#save();
  }

  /** A title was moved, deleted or given another match: what was found out about it no longer counts. */
  forget(title) {
    if (!Object.hasOwn(this.#data.results, title)) return;
    this.#remove([title]);
    this.#changed();
  }

  /**
   * For the page: the run, and the results since `token` (the one of the last answer). full: these
   * are all there are. boot and seq tell the page which rows are newer than what it has.
   */
  status(token = "") {
    const [boot, version, since] = String(token).split(":");
    const known = boot === this.#boot ? Number(since) || 0 : null; // null: the page has nothing of this server's
    const full = known === null || Number(version) !== this.#version;
    const results = [];
    for (const [title, { library, result }] of Object.entries(this.#data.results)) {
      const seq = this.#seqs.get(title);
      const isNew = known !== null && seq > known;
      if (full || isNew) results.push({ path: title, library, seq, result, ...(isNew && this.#rows.has(title) ? { row: this.#rows.get(title) } : {}) });
    }
    return { token: `${this.#boot}:${this.#version}:${this.#seq}`, boot: this.#boot, seq: this.#seq, run: this.run, full, results };
  }
}
