// Fits the timing of an English subtitle file that is already next to its video (those the
// daemon downloads are fitted by subtitle-fetch.js). The file is only changed when the result
// looks right, and is kept as it was in data/subtitles/before-sync.
//
// The finished jobs stay in the queue: they are what remembers which files were done, as long
// as the subtitle and its video are the same (see stampOf).
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readInfoYaml } from "../../info-yaml.js";
import { listVideoFiles } from "../../files.js";
import { probeTracks } from "../../mediainfo.js";
import { englishFiles } from "../../subtitles/english.js";
import { fetchedRecord, recordSync } from "../../subtitles/record.js";
import { doubts, srtCues, syncSubtitle } from "../../subtitles/sync.js";
import { parseEpisode } from "../../tv.js";
import { FETCH } from "./subtitle-fetch.js";

export const SYNC = "subtitle-sync";
const PRIORITY = 20; // after every download
const MIN_CUES = 10;
const CLOSE_ENOUGH = 0.1; // seconds: not worth changing a file for

const sha1 = data => crypto.createHash("sha1").update(data).digest("hex");

/** What a job was done for: another subtitle or video in its place has to be fitted anew. */
async function stampOf(video, file) {
  const stats = await Promise.all([file, video].map(f => fs.stat(f).catch(() => null)));
  return stats.every(Boolean) ? stats.map(s => `${s.size}:${Math.round(s.mtimeMs)}`).join("|") : null;
}

/** The English subtitle files of a video whose timing can be fitted. */
const fittable = async (video, alone) => (await englishFiles(video, { alone })).filter(f => path.extname(f).toLowerCase() === ".srt");

/** What several files come to: "complete", "doubtful" or "not_checked". */
const together = states => (states.length && states.every(s => s === "complete") ? "complete" : states.includes("doubtful") ? "doubtful" : "not_checked");

export function subtitleSync({ queue, locks, dir, sync = syncSubtitle }) {
  /** Whether one subtitle file's timing fits: "complete", "doubtful" (someone should look) or "not_checked". */
  async function stateOf(video, file) {
    const job = queue.find(SYNC, file);
    if (job && job.result?.stamp && job.result.stamp === (await stampOf(video, file))) {
      if (job.state === "done") return "complete";
      if (job.state === "review") return "doubtful";
    }
    const fetched = queue.find(FETCH, video);
    if (fetched?.result?.to === file) {
      const kept = fetched.state === "done" && fetched.result.doubts?.length > 0;
      if (fetchedRecord(fetched.result, { kept }).sync_status === "complete") return "complete";
      if (fetched.state === "review" && fetched.result.offset != null) return "doubtful"; // it is under "Check these" already
    }
    return "not_checked";
  }

  /** The sync_status of some videos' subtitle files together. `known`: states by file, newer than the queue's. */
  async function statusOf(videos, { alone = false, known = {} } = {}) {
    const states = [];
    for (const video of videos) {
      for (const file of await fittable(video, alone)) states.push(known[file] ?? (await stateOf(video, file)));
    }
    return together(states);
  }

  /** Bring sync_status in the title's info.yaml up to date; the caller has the folder's lock. */
  async function note(p, known) {
    const videos = p.kind === "tv" ? await listVideoFiles(p.folder) : [p.path];
    await recordSync(p.folder, await statusOf(videos, { alone: p.alone, known }));
  }

  /**
   * Queue a job for each of a title's English subtitle files whose timing isn't known to fit:
   * { files, complete, doubtful, queued } (counts). With `enqueue` off nothing is queued.
   */
  async function plan(row, { signal, enqueue = true } = {}) {
    const tv = row.kind === "tv";
    const videos = tv ? await listVideoFiles(row.path, { signal }) : row.mainVideo ? [path.join(row.path, row.mainVideo)] : [];
    const alone = !tv && row.videos === 1;
    // What a movie's info.yaml says counts too: it may be from before the job was forgotten, or set by hand.
    const settled = !tv && (await readInfoYaml(row.path).catch(() => null))?.subtitles?.eng?.sync_status === "complete";
    const out = { files: 0, complete: 0, doubtful: 0, queued: 0 };
    for (const video of videos) {
      signal?.throwIfAborted();
      for (const file of await fittable(video, alone)) {
        out.files += 1;
        const state = settled ? "complete" : await stateOf(video, file);
        if (state !== "not_checked") {
          out[state] += 1;
          continue;
        }
        if (!enqueue) continue;
        const episode = tv ? parseEpisode(video) : null;
        const job = queue.add({
          type: SYNC,
          key: file,
          priority: PRIORITY,
          payload: {
            path: video, file, folder: row.path, alone, kind: row.kind, name: row.name, year: row.year, tmdbId: row.tmdbId,
            ...(tv ? { season: episode?.season, episode: episode?.episodes[0] } : {})
          }
        });
        // Done for another version of the file, or given up on earlier.
        if (job.state !== "running" && job.state !== "waiting") queue.update(job, { state: "waiting", attempts: 0, nextAt: 0, error: null, result: null });
        out.queued += 1;
      }
    }
    return out;
  }

  /** Put the fitted text in the file's place, keeping a copy of what it was. */
  async function replace(file, before, text) {
    const kept = path.join(dir, "before-sync");
    await fs.mkdir(kept, { recursive: true });
    await fs.writeFile(path.join(kept, `${sha1(before).slice(0, 12)} ${path.basename(file).slice(-200)}`), before);
    const tmp = path.join(path.dirname(file), `.${sha1(file).slice(0, 12)}.subtitle.tmp`);
    try {
      await fs.writeFile(tmp, text);
      await fs.chmod(tmp, (await fs.stat(file)).mode).catch(() => {});
      await fs.rename(tmp, file);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  async function run(job, { signal, progress }) {
    const p = job.payload;
    const stamp = await stampOf(p.path, p.file);
    if (!stamp) return null; // moved or deleted
    const before = await fs.readFile(p.file);
    const tracks = await probeTracks(p.path);
    if (!tracks) throw new Error("The video file could not be read");

    progress("Fitting the timing");
    await fs.mkdir(dir, { recursive: true });
    const out = path.join(dir, `${sha1(p.file)}.fitted.srt`);
    let synced;
    let text;
    try {
      synced = await sync(p.path, p.file, out, { signal });
      text = await fs.readFile(out, "utf8");
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Its timing could not be checked: ${error.message}`);
    } finally {
      await fs.rm(out, { force: true });
    }
    const cues = srtCues(text);
    const reasons = cues.length < MIN_CUES ? ["it has next to no lines"] : doubts(cues, tracks.seconds, synced);
    const moved = !reasons.length && (Math.abs(synced.offset) >= CLOSE_ENOUGH || (synced.scale != null && Math.abs(synced.scale - 1) > 1e-4));

    const release = await locks.acquire([p.folder], "The daemon fitting subtitles", { patient: true, signal });
    try {
      const now = await stampOf(p.path, p.file);
      if (!now) return null;
      if (now !== stamp) throw new Error("The subtitle or the video was replaced meanwhile");
      if (moved) {
        await replace(p.file, before, text);
        console.log(`[daemon] moved the timing of ${p.file} by ${synced.offset} s`);
      }
      const fetched = queue.find(FETCH, p.path);
      if (fetched?.result?.to === p.file && !reasons.length) {
        // The daemon's own file: it still has to know it as its own, to be able to take it away.
        const sum = moved && fetched.result.sha1 === sha1(before) ? sha1(text) : fetched.result.sha1;
        queue.update(fetched, {
          result: { ...fetched.result, sha1: sum, offset: synced.offset, doubts: [] },
          ...(fetched.state === "review" ? { state: "done" } : {})
        });
      }
      await note(p, { [p.file]: reasons.length ? "doubtful" : "complete" });
    } finally {
      release();
    }
    return {
      state: reasons.length ? "review" : "done",
      result: { to: p.file, offset: moved ? synced.offset : reasons.length ? synced.offset : 0, doubts: reasons, stamp: await stampOf(p.path, p.file), at: Date.now() }
    };
  }

  const actions = {
    /** Someone looked: the timing is fine as it is. */
    keep: async job => {
      const release = await locks.acquire([job.payload.folder], "Noting that subtitles are fine");
      try {
        await note(job.payload, { [job.payload.file]: "complete" });
      } finally {
        release();
      }
      queue.update(job, { state: "done", result: { ...job.result, offset: 0, doubts: [] } });
    },
    retry: job => queue.update(job, { state: "waiting", attempts: 0, nextAt: 0, error: null, manual: true }),
    skip: job => queue.remove(job.id)
  };
  const allowed = { keep: ["review"], retry: ["failed", "waiting"], skip: ["failed", "waiting"] };

  return { type: SYNC, run, plan, statusOf, actions, allowed };
}
