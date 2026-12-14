// The API of the Subtitles and Daemon pages.
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import { FETCH } from "./jobs/subtitle-fetch.js";
import { SYNC } from "./jobs/subtitle-sync.js";
import { SCAN } from "./jobs/subtitle-scan.js";
import { byTurn } from "./queue.js";
import { playInfo } from "../mediainfo.js";
import { PROVIDER } from "../subtitles/opensubtitles.js";
import { LANGUAGE_CODES } from "../sidecars.js";
import { ENGLISH_SHARE } from "../subtitles/assume.js";
import { srtLines } from "../subtitles/sync.js";
import { deleteSubtitle, isUnknown, setSubtitleLanguage, unknownSubtitles } from "../subtitles/unknown.js";

const SHOWN = 50; // jobs listed of each kind

const plain = text => String(text ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** What a job can be found by: its title, year, episode (s01e02), and its file's and folder's names. */
function jobText({ payload: p }) {
  const pad = n => String(n).padStart(2, "0");
  return [p.name, p.year, p.season != null && `s${pad(p.season)}e${pad(p.episode)}`, path.basename(p.path || ""), path.basename(p.file || ""), path.basename(p.folder || "")]
    .filter(Boolean).join(" ");
}

export function createDaemonRouter({ daemon, queue, locks, limits, client, fetchJobs, syncJobs, scanJobs, reanalysis }) {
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

  /**
   * Everything on the page; with ?q=, only the jobs and files that have all those words.
   * What is to be reviewed can be narrowed down further: by words (?reviewQ=) and by kind (?reviewKind=movie or tv). */
  router.get("/", (req, res) => {
    const now = Date.now();
    const matcher = q => {
      const words = plain(q).split(/\s+/).filter(Boolean);
      return text => words.every(w => plain(text).includes(w));
    };
    const matches = matcher(req.query.q);
    const inReview = matcher(req.query.reviewQ);
    const { reviewKind } = req.query;
    const toReview = jobs => jobs.filter(j => inReview(jobText(j)) && (!reviewKind || (j.payload.kind === "tv") === (reviewKind === "tv")));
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
      review: list(toReview(inState("review")), newest),
      failed: list(inState("failed"), newest),
      next: list(waiting.filter(j => j.nextAt <= now || j.error), byTurn),
      notFound: list(waiting.filter(j => j.nextAt > now && !j.error), (a, b) => a.nextAt - b.nextAt),
      done: list(inState("done"), newest),
      syncReview: list(toReview(syncsIn("review")), newest),
      syncFailed: list(toReview(syncsIn("failed")), newest),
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

  /** Only the videos the last scan listed: no other files can be read or changed this way. */
  const listedUnknown = video => {
    if (!scanJob()?.result?.unknown?.includes(video)) throw new Error("That video is no longer in the list");
    return video;
  };

  /**
   * The subtitles of a video that don't say their language, with some of their lines: { subtitles, languages, threshold }.
   * gone: they all say it by now, so the video is taken off the list. */
  router.get("/unknown", async (req, res) => {
    try {
      const video = listedUnknown(String(req.query.path));
      const subtitles = await unknownSubtitles(video);
      const gone = !(await isUnknown(video));
      if (gone) scanJobs.notUnknown(new Set([video]));
      res.json({ subtitles, gone, languages: LANGUAGE_CODES, threshold: ENGLISH_SHARE });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  /** Change one of a video's subtitles ({ path, id } in the request): { left } says whether the video has others without a language. */
  const changeUnknown = (label, change) => async (req, res) => {
    try {
      const video = listedUnknown(String(req.body?.path));
      const release = await locks.acquire([path.dirname(video)], label);
      let left;
      try {
        left = (await change(video, String(req.body.id), req.body)) === "unknown";
      } finally {
        release();
      }
      if (!left) scanJobs.notUnknown(new Set([video]));
      res.json({ left });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  };

  router.post("/unknown", changeUnknown("Setting the language of subtitles", (video, id, { language }) => {
    if (!LANGUAGE_CODES.includes(language)) throw new Error("Choose a language");
    return setSubtitleLanguage(video, id, language);
  }));
  router.delete("/unknown", changeUnknown("Deleting subtitles", deleteSubtitle));

  const versionsOf = async job => {
    if (!job || !kinds[job.type] || !(job.result?.to || job.payload.file)) throw new Error("That job is no longer in the queue, or has no subtitles");
    return kinds[job.type].versions(job);
  };
  const linesOf = async file => srtLines(await fs.readFile(file).catch(() => {
    throw new Error(`The subtitle file is gone or can't be read: ${path.basename(file)}`);
  }));

  /**
   * What the player needs to show a job's video with the subtitles it is about: { path, file, seconds, direct,
   * current, versions }. `versions`: { modified: lines, unmodified: lines }, before and after the daemon fitted the
   * timing; `current` is the one the file is. Without lines (null) it can be asked for; left out, there is none.
   */
  router.get("/job/:id/play", async (req, res) => {
    try {
      const job = queue.get(req.params.id);
      const versions = await versionsOf(job);
      const { current } = versions;
      const file = await versions[current]();
      const lines = await linesOf(file);
      const info = await playInfo(job.payload.path);
      if (!info) throw new Error("The video file could not be read");
      const shownVersions = { [current]: lines };
      if (current === "unmodified") shownVersions.modified = null; // may have to be made first
      else {
        const before = await versions.unmodified().then(linesOf).catch(() => null);
        if (before) shownVersions.unmodified = before;
      }
      res.json({ path: job.payload.path, file, ...info, current, versions: shownVersions });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  /** The lines of one version of a job's subtitle; the modified one may have to be made first. */
  router.get("/job/:id/lines/:version", async (req, res) => {
    try {
      const { version } = req.params;
      if (!["modified", "unmodified"].includes(version)) throw new Error("Unknown version");
      const versions = await versionsOf(queue.get(req.params.id));
      res.json({ lines: await linesOf(await versions[version]()) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post("/job", async (req, res) => {
    try {
      const { id, action } = req.body || {};
      const job = queue.get(String(id));
      const jobs = job && kinds[job.type];
      if (!jobs) throw new Error("That job is no longer in the queue");
      if (!Object.hasOwn(jobs.actions, action)) throw new Error("Unknown action");
      if (!jobs.allowed[action].includes(job.state)) throw new Error("That can't be done with this job now");
      await jobs.actions[action](job, req.body);
      daemon.wake();
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  return router;
}
