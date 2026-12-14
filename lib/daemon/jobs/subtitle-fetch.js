// Finds English subtitles for one video, fits their timing to it and saves them next to it.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { probeTracks } from "../../mediainfo.js";
import { englishSubtitles } from "../../subtitles/english.js";
import { refreshSubtitleLanguages } from "../../subtitles/languages.js";
import { PROVIDER, movieHash } from "../../subtitles/opensubtitles.js";
import { queuePriority } from "../../subtitles/priority.js";
import { fetchedRecord, recordEnglish } from "../../subtitles/record.js";
import { fittedVersions } from "../../subtitles/fitted.js";
import { replaceSubtitle } from "../../subtitles/replace.js";
import { doubts, manualOffset, shiftSrt, srtCues, srtLines, syncSubtitle } from "../../subtitles/sync.js";
import { SYNC } from "./subtitle-sync.js";

export const FETCH = "subtitle-fetch";
const DAY = 24 * 3600_000;
const LOOK_AGAIN = [1 * DAY, 7 * DAY, 30 * DAY]; // after finding none; then every 30 days
const MIN_CUES = 10;

const sha1 = data => crypto.createHash("sha1").update(data).digest("hex");
const exists = file => fs.lstat(file).then(() => true, () => false);

/**
 * @param {string} options.dir  where the subtitles are kept as they were downloaded
 * @param {object} options.client  OpenSubtitles
 */
export function subtitleFetch({ queue, limits, locks, client, dir, sync = syncSubtitle }) {
  const none = (job, message) => {
    const searches = (job.searches || 0) + 1;
    const wait = LOOK_AGAIN[Math.min(searches, LOOK_AGAIN.length) - 1];
    return { state: "waiting", nextAt: Date.now() + wait, searches, manual: false, note: message };
  };

  /** Where a subtitle is kept as it was downloaded. */
  const downloaded = fileId => path.join(dir, `${Number(fileId)}.srt`);

  const fitted = fittedVersions({ dir, sync });

  /** The fitted version of a download that was saved as it was: { key, file }. */
  async function modified({ id, payload: p, result }) {
    const stat = await fs.stat(p.path);
    const key = `${id}-${sha1(`${result.fileId}|${stat.size}:${Math.round(stat.mtimeMs)}`).slice(0, 12)}`;
    return { key, file: await fitted.get(key, p.path, downloaded(result.fileId)) };
  }

  /** The versions of a job's subtitle to compare: where each is, and which is next to the video now. */
  async function versions(job) {
    const { to, fileId } = job.result;
    const [now, was] = await Promise.all([to, downloaded(fileId)].map(f => fs.readFile(f).catch(() => null)));
    const asDownloaded = Boolean(now && was?.equals(now));
    return {
      current: asDownloaded ? "unmodified" : "modified",
      modified: async () => (asDownloaded ? (await modified(job)).file : to),
      unmodified: async () => (asDownloaded ? to : downloaded(fileId))
    };
  }

  /** Write `text` next to the video, never over anything; false when something is there already. */
  async function saveNew(text, to) {
    const tmp = path.join(path.dirname(to), `.${sha1(to).slice(0, 12)}.subtitle.tmp`);
    try {
      await fs.writeFile(tmp, text);
      // A link appears whole or not at all, and fails when the name is taken.
      await fs.link(tmp, to);
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  async function run(job, { signal, progress }) {
    const p = job.payload;
    const before = await fs.stat(p.path).catch(() => null);
    if (!before) return null; // moved or deleted; the next scan finds it where it is now
    const tracks = await probeTracks(p.path);
    if (!tracks) throw new Error("The video file could not be read");
    if ((await englishSubtitles(p.path, tracks, { alone: p.alone, filesOnly: job.filesOnly })) !== "no") return null;

    progress("Searching");
    const hash = await movieHash(p.path);
    const found = await client.search({ ...p, hash, names: [p.path, p.original].filter(Boolean).map(n => path.basename(n)) }, { signal });
    const rejected = job.rejected || [];
    const pick = found.find(c => !rejected.includes(c.fileId));
    if (!pick) return none(job, found.length ? "No other English subtitles yet" : "No English subtitles yet");

    // Kept as downloaded, so that trying again doesn't cost another download.
    await fs.mkdir(dir, { recursive: true });
    const original = downloaded(pick.fileId);
    let text = await fs.readFile(original, "utf8").catch(() => null);
    if (text === null) {
      progress("Downloading");
      const got = await client.download(pick.fileId, { signal });
      text = got.text;
      await fs.writeFile(`${original}.tmp`, text);
      await fs.rename(`${original}.tmp`, original);
      limits.set(PROVIDER, { remaining: got.remaining, more: got.more, resetAt: got.resetAt });
      if (client.usedUp) limits.block(client.usedUp);
    }
    if (srtCues(text).length < MIN_CUES) {
      return { state: "waiting", nextAt: 0, rejected: [...rejected, pick.fileId], note: "That one was empty or not a subtitle" };
    }

    let synced = null;
    const reasons = [];
    if (!pick.hashMatch) {
      progress("Fitting the timing");
      const out = path.join(dir, `${Number(pick.fileId)}.synced.srt`);
      try {
        synced = await sync(p.path, original, out, { signal });
        const fitted = await fs.readFile(out, "utf8");
        if (srtCues(fitted).length < MIN_CUES) throw new Error("the result was empty");
        text = fitted;
      } catch (error) {
        signal.throwIfAborted();
        synced = null;
        reasons.push(`its timing could not be checked (${error.message})`);
      } finally {
        await fs.rm(out, { force: true });
      }
    }
    reasons.push(...doubts(srtCues(text), tracks.seconds, synced));

    progress("Saving");
    const stem = p.path.slice(0, -path.extname(p.path).length);
    const to = `${stem}.eng${pick.hearingImpaired ? ".sdh" : ""}.srt`;
    const result = {
      to, sha1: sha1(text), fileId: pick.fileId, release: pick.release,
      hashMatch: pick.hashMatch, offset: synced?.offset ?? null, doubts: reasons, at: Date.now()
    };
    const release = await locks.acquire([p.folder], "The daemon saving subtitles", { patient: true, signal });
    try {
      const now = await fs.stat(p.path).catch(() => null);
      if (!now) return null;
      if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) throw new Error("The video file was replaced meanwhile");
      if (!(await saveNew(text, to))) return null; // someone else put one there
      if (p.kind !== "tv") {
        await refreshSubtitleLanguages(p.folder);
        await recordEnglish(p.path, { tracks, alone: p.alone, fetched: fetchedRecord(result), replace: true });
      }
    } finally {
      release();
    }
    console.log(`[daemon] added ${to}`);
    return {
      state: reasons.length ? "review" : "done",
      note: null,
      manual: false,
      result
    };
  }

  /** Remove subtitles this job added, unless they were changed since. */
  async function removeSaved(job) {
    const { to, sha1: sum } = job.result || {};
    if (!to) return;
    const release = await locks.acquire([path.dirname(to)], "Removing subtitles");
    try {
      if (!(await exists(to))) return;
      if (sha1(await fs.readFile(to)) !== sum) throw new Error("That subtitle file was changed since, so it was left alone");
      await fs.rm(to);
      const fitting = queue.find(SYNC, to); // what was found out about its timing goes with it
      if (fitting && fitting.state !== "running") queue.remove(fitting.id);
      console.log(`[daemon] removed ${to}`);
      if (job.payload.kind !== "tv") {
        await refreshSubtitleLanguages(job.payload.folder);
        await recordEnglish(job.payload.path, { alone: job.payload.alone, replace: true });
      }
    } finally {
      release();
    }
  }

  /** The user looked at the subtitles this job added and they are fine: so is their timing. */
  async function noteKept({ payload: p, result }) {
    if (p.kind === "tv" || !result?.to) return;
    const release = await locks.acquire([p.folder], "Noting that subtitles are fine");
    try {
      if (!(await exists(result.to))) return;
      await recordEnglish(p.path, { alone: p.alone, fetched: fetchedRecord(result, { kept: true }), replace: true });
    } finally {
      release();
    }
  }

  /** Give a title's jobs their place in the queue for its subtitle_priority. */
  function prioritise(folder, level) {
    for (const job of queue.jobs) {
      if (job.type !== FETCH || job.payload.folder !== folder) continue;
      job.payload.base ??= job.priority; // queued before there were priorities
      job.priority = queuePriority(job.payload.base, level);
    }
    queue.changed();
  }

  /** Automatic downloads wait for the end of the daily limit's day; those asked for by hand don't. */
  const held = job => !job.manual && Date.now() < limits.opensAt(PROVIDER);

  /** What the Subtitles and Daemon pages' buttons do with a job. */
  const asDownloaded = job => fs.readFile(downloaded(job.result.fileId)).catch(() => {
    throw new Error("The subtitles as they were downloaded are gone");
  });

  /** Put another version in the place of the subtitles this job added, which someone found to fit. */
  async function use(job, text, offset) {
    const { to, sha1: sum } = job.result;
    const release = await locks.acquire([job.payload.folder], "Changing the timing of subtitles");
    try {
      const before = await fs.readFile(to);
      if (sha1(before) !== sum) throw new Error("That subtitle file was changed since, so it was left alone");
      await replaceSubtitle(to, before, text, dir);
      queue.update(job, { result: { ...job.result, sha1: sha1(text), offset } });
    } finally {
      release();
    }
    await noteKept(job);
    queue.update(job, { state: "done" });
  }

  const actions = {
    keep: async job => {
      await noteKept(job);
      queue.update(job, { state: "done" });
    },
    /** Someone looked: the subtitles were right as they were downloaded. */
    unmodified: async job => use(job, await asDownloaded(job), null),
    /** Someone looked: they were saved as downloaded, but the fitted version is the right one. */
    modified: async job => {
      const { key, file } = await modified(job);
      const text = await fs.readFile(file);
      if (!srtLines(text).length) throw new Error("The modified version has no lines in it");
      await use(job, text, null);
      await fitted.drop(key);
    },
    /** Someone moved the timing of the download by hand, by `offset` seconds. */
    manual: async (job, { offset }) => {
      const seconds = manualOffset(offset);
      await use(job, shiftSrt(await asDownloaded(job), seconds), seconds);
    },
    skip: job => queue.update(job, { state: "dismissed" }),
    retry: job => queue.update(job, { state: "waiting", attempts: 0, nextAt: 0, error: null, manual: true }),
    remove: async job => {
      await removeSaved(job);
      queue.update(job, { state: "dismissed", result: null });
    },
    another: async job => {
      const { fileId } = job.result;
      await removeSaved(job);
      queue.update(job, {
        state: "waiting", attempts: 0, nextAt: 0, manual: true, result: null, error: null,
        rejected: [...(job.rejected || []), fileId]
      });
    }
  };
  // In which states each makes sense.
  const allowed = {
    keep: ["review"], unmodified: ["review"], modified: ["review"], manual: ["review"], another: ["review", "done"], remove: ["review", "done"],
    retry: ["failed", "waiting"], skip: ["failed", "waiting"]
  };

  return { type: FETCH, run, provider: PROVIDER, ready: () => client.configured, held, versions, actions, allowed, prioritise };
}
