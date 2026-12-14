// The Daemon page's API.
import path from "node:path";
import express from "express";
import { FETCH } from "./jobs/subtitle-fetch.js";
import { SYNC } from "./jobs/subtitle-sync.js";
import { SCAN } from "./jobs/subtitle-scan.js";
import { byTurn } from "./queue.js";
import { PROVIDER } from "../subtitles/opensubtitles.js";

const SHOWN = 50; // jobs listed of each kind

const plain = text => String(text ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** What a job can be found by: its title, year, episode (s01e02), and its file's and folder's names. */
function jobText({ payload: p }) {
  const pad = n => String(n).padStart(2, "0");
  return [p.name, p.year, p.season != null && `s${pad(p.season)}e${pad(p.episode)}`, path.basename(p.path || ""), path.basename(p.file || ""), path.basename(p.folder || "")]
    .filter(Boolean).join(" ");
}

export function createDaemonRouter({ daemon, queue, limits, client, fetchJobs, syncJobs, reanalysis }) {
  const router = express.Router();
  const kinds = { [FETCH]: fetchJobs, [SYNC]: syncJobs };
  const scanJob = () => queue.find(SCAN, "nightly");

  const shown = job => {
    const { path: video, file, kind, name, year, tmdbId, season, episode } = job.payload; // file: the subtitle to fit
    const { id, state, attempts, nextAt, note, error, progress, result, manual } = job;
    return {
      id, state, manual, attempts, nextAt, note, error, progress, path: video, file, kind, name, year, tmdbId, season, episode,
      result: result && { to: result.to, release: result.release, hashMatch: result.hashMatch, offset: result.offset, doubts: result.doubts, at: result.at }
    };
  };
  const list = (jobs, order) => ({ total: jobs.length, jobs: jobs.sort(order).slice(0, SHOWN).map(shown) });

  /** Everything on the page; with ?q=, only the jobs and files that have all those words. */
  router.get("/", (req, res) => {
    const now = Date.now();
    const words = plain(req.query.q).split(/\s+/).filter(Boolean);
    const matches = text => !words.length || words.every(w => plain(text).includes(w));
    const files = (list = []) => list.filter(f => matches(path.basename(f)));
    const jobs = queue.jobs.filter(j => j.type === FETCH && matches(jobText(j)));
    const inState = state => jobs.filter(j => j.state === state);
    const syncs = queue.jobs.filter(j => j.type === SYNC && matches(jobText(j)));
    const syncsIn = state => syncs.filter(j => j.state === state);
    const waiting = inState("waiting");
    const newest = (a, b) => b.updatedAt - a.updatedAt;
    const scan = scanJob();
    const { remaining = null, more = false, resetAt = null } = limits.get(PROVIDER);
    const current = daemon.current;
    res.json({
      running: daemon.running,
      reanalysis: reanalysis.running ? { library: reanalysis.run.library, done: reanalysis.run.done, total: reanalysis.run.total } : null,
      paused: queue.data.paused,
      configured: client.configured,
      blocked: limits.blocked(PROVIDER),
      opensAt: limits.opensAt(PROVIDER), // automatic downloads wait until then
      // What was left is only true until the limit starts over.
      remaining: resetAt && resetAt > now ? remaining : null,
      more, // keys it isn't known of yet have some left too
      current: current && (current.type !== SCAN ? shown(current) : { scan: true, progress: current.progress }),
      scan: scan && { state: scan.state, error: scan.error, result: scan.result && { ...scan.result, unknown: files(scan.result.unknown), skipped: files(scan.result.skipped), renamed: files(scan.result.renamed), labelled: files(scan.result.labelled) } },
      review: list(inState("review"), newest),
      failed: list(inState("failed"), newest),
      next: list(waiting.filter(j => j.nextAt <= now || j.error), byTurn),
      notFound: list(waiting.filter(j => j.nextAt > now && !j.error), (a, b) => a.nextAt - b.nextAt),
      done: list(inState("done"), newest),
      syncReview: list(syncsIn("review"), newest),
      syncFailed: list(syncsIn("failed"), newest),
      syncNext: list(syncsIn("waiting"), byTurn),
      syncDone: list(syncsIn("done"), newest)
    });
  });

  router.post("/pause", (req, res) => {
    daemon.pause(Boolean(req.body?.paused));
    res.json({ paused: queue.data.paused });
  });

  /** Look for missing subtitles now. */
  router.post("/scan", (req, res) => {
    const job = queue.add({ type: SCAN, key: "nightly", priority: 0 });
    if (job.state !== "running") daemon.requeue(job);
    res.json({ ok: true });
  });

  router.post("/job", async (req, res) => {
    try {
      const { id, action } = req.body || {};
      const job = queue.get(String(id));
      const jobs = job && kinds[job.type];
      if (!jobs) throw new Error("That job is no longer in the queue");
      if (!Object.hasOwn(jobs.actions, action)) throw new Error("Unknown action");
      if (!jobs.allowed[action].includes(job.state)) throw new Error("That can't be done with this job now");
      await jobs.actions[action](job);
      daemon.wake();
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  return router;
}
