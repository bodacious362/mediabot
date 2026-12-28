// Runs the jobs of a backup: scan everything, then copy and delete, one job after the other.
//
// Nothing is deleted when a listing is incomplete or the source is empty (a drive that isn't
// mounted looks like that), and by default only once everything is copied.
import { decodeFatName, encodeFatName } from "../fat-names.js";
import { TEMP_DIR } from "./local.js";
import { excluder } from "./match.js";
import { onlyTitles, titlesHeldBack, withoutTitles } from "./filter.js";
import { partName, RESUME_MIN, staleParts } from "./partial.js";
import { buildPlan, groupDifferences, windowsNameProblem } from "./plan.js";

const PROGRESS_INTERVAL_MS = 250;
const ATTEMPTS = 3;

/** At the root of a drive, not part of what is backed up. backup.log is the drive's backup history. */
export const DRIVE_FILES = ["/backup.log", "/backup.log.tmp", "/lost+found/", "/System Volume Information/", "/$RECYCLE.BIN/"];

// These will hit every following file too, so the run stops. Anything else only fails the one file.
const FATAL_CODES = new Set(["ENOSPC", "EDQUOT", "EROFS", "EIO", "ENODEV", "ENXIO", "ENOTCONN", "ESTALE"]);
// Trying again won't help. 2 and 3 are SFTP's "no such file" and "permission denied".
const FINAL_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EINVAL", "ENAMETOOLONG", "EISDIR", "ENOTDIR", 2, 3]);

export function formatBytes(n) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

const files = n => `${n} file${n === 1 ? "" : "s"}`;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Counts bytes and files, per job and in total. */
class Progress {
  constructor(scans, send) {
    this.send = send;
    this.jobs = scans.map(({ job, plan }) => ({
      name: job.name,
      status: plan ? "pending" : "error",
      bytesCopied: 0,
      bytesToCopy: plan?.copyBytes ?? 0,
      filesDone: 0,
      filesToCopy: plan?.copies.length ?? 0
    }));
    this.active = new Map(); // what each worker is copying
    this.speed = 0;
    this.last = { sent: 0, time: Date.now(), bytes: 0 };
  }

  sum(key) {
    return this.jobs.reduce((total, job) => total + job[key], 0);
  }

  /** Count bytes that weren't copied just now, so that they don't show in the speed. */
  adjust(job, bytes) {
    job.bytesCopied += bytes;
    this.last.bytes += bytes;
  }

  update(force = false) {
    const now = Date.now();
    if (!force && now - this.last.sent < PROGRESS_INTERVAL_MS) return;
    this.last.sent = now;
    const bytesCopied = this.sum("bytesCopied");
    const bytesToCopy = this.sum("bytesToCopy");
    const elapsed = now - this.last.time;
    if (elapsed >= PROGRESS_INTERVAL_MS) {
      const current = Math.max(0, (bytesCopied - this.last.bytes) / (elapsed / 1000));
      this.speed = this.speed ? this.speed * 0.8 + current * 0.2 : current;
      Object.assign(this.last, { time: now, bytes: bytesCopied });
    }
    const percent = (done, total) => (total ? Math.min(100, (done / total) * 100) : 100);
    this.send({
      percent: percent(bytesCopied, bytesToCopy),
      bytesCopied,
      bytesToCopy,
      filesDone: this.sum("filesDone"),
      filesToCopy: this.sum("filesToCopy"),
      speedBps: this.speed,
      etaSec: this.speed > 0 ? Math.max(0, bytesToCopy - bytesCopied) / this.speed : null,
      files: [...this.active.values()],
      jobs: this.jobs.map(job => ({ ...job, percent: job.status === "pending" ? 0 : percent(job.bytesCopied, job.bytesToCopy) }))
    });
  }
}

const emptySummary = job => ({
  name: job.name, ok: false, error: "", dryRun: false,
  copied: 0, copiedBytes: 0, skipped: 0, skippedBytes: 0, deleted: 0, failed: 0, conflicts: 0, links: 0,
  deletesSkipped: "", filesAfter: 0, bytesAfter: 0, heldBack: 0
});

/** What removing these entries takes, in the order a plan lists its deletes: files, then folders, deepest first. */
function deletionOrder(entries) {
  const files = [];
  const dirs = [];
  for (const [dest, entry] of entries) {
    if (entry.kind === "other") continue;
    (entry.kind === "dir" ? dirs : files).push({ dest, size: entry.size || 0, isDir: entry.kind === "dir" });
  }
  const depth = item => item.dest.split("/").length;
  const byPath = (a, b) => (a.dest < b.dest ? -1 : 1);
  files.sort(byPath);
  dirs.sort((a, b) => depth(b) - depth(a) || byPath(a, b));
  return [...files, ...dirs];
}

/** The text of a small file of a folder. */
async function readText(folder, rel) {
  const file = await folder.open(rel);
  try {
    const parts = [];
    for await (const chunk of file.read(0)) parts.push(Buffer.from(chunk));
    return Buffer.concat(parts).toString("utf8");
  } finally {
    await file.close();
  }
}

/**
 * @param {object[]} jobs  from parseConfig()
 * @param {object} options
 * @param {(location) => Promise<Folder>} options.open  a job's source or destination → a LocalFolder or RemoteFolder
 * @param {(event: "line"|"scan"|"preflight"|"progress", data) => void} options.emit
 * @param {(job, summary, changed: string[]) => Promise<void>} [options.onJobDone]  after a job that wasn't a dry run, even a
 *   failed one; `changed` has what was written or deleted, relative to the destination
 * @param {(job, differences: object[], summary) => void} [options.onCompared]  after comparing a job; see groupDifferences()
 * @param {CopyStatus} [options.status]  remembers how far half-copied files are
 * @param {string} [options.folder]  only sync this folder at the top of the jobs, by its name on the destination; "" is the files beside them
 * @returns {Promise<object[]>}  one summary per job. Throws when cancelled, or on an error that affects everything.
 */
export async function runJobs(jobs, { open, emit, onJobDone, onCompared, status, folder, signal, dryRun = false, allowEmptySource = false, retryDelay = 1000 }) {
  const line = (type, text) => emit("line", { type, text });
  const summaries = jobs.map(emptySummary);

  /* ---------- Scan ---------- */

  const scan = {
    current: "", scanned: 0, total: jobs.length, listed: 0,
    filesToCopy: 0, bytesToCopy: 0, filesToSkip: 0, filesToDelete: 0, bytesToDelete: 0,
    jobs: jobs.map(job => ({ name: job.name, status: "pending" }))
  };

  async function scanJob(job, summary) {
    const source = await open(job.source);
    const destination = await open(job.destination);
    const base = [...job.exclude, `${TEMP_DIR}/`];
    let lastSent = 0;
    const counts = [0, 0];
    const onCount = side => n => {
      counts[side] = n;
      scan.listed = counts[0] + counts[1];
      if (Date.now() - lastSent < PROGRESS_INTERVAL_MS) return;
      lastSent = Date.now();
      emit("scan", scan);
    };
    const mapName = source.fat === destination.fat ? undefined : destination.fat ? encodeFatName : decodeFatName;
    const patternsOn = side => {
      const excluded = excluder(side.isDriveRoot ? [...base, ...DRIVE_FILES] : base);
      if (!side.fat) return excluded;
      // On such a drive "a:b" is stored as "a：b"; a pattern may mean either.
      return (rel, isDir) => excluded(rel, isDir) || excluded(rel.split("/").map(decodeFatName).join("/"), isDir);
    };
    const key = name => (destination.caseInsensitive ? name.toLowerCase() : name);
    let sourceIsEmpty = true;
    const excludedOn = side => {
      const excluded = patternsOn(side);
      return (rel, isDir) => {
        if (excluded(rel, isDir)) return true;
        if (side === source) sourceIsEmpty = false;
        if (folder === undefined || rel.includes("/")) return false; // what is in another folder isn't even listed
        if (!folder || !isDir) return Boolean(folder) || isDir;
        return key(side === source && mapName ? mapName(rel) : rel) !== key(folder);
      };
    };
    // Both are waited for, so that neither goes on in the background when the other fails.
    const [src, dst] = await Promise.allSettled([
      source.walk({ excluded: excludedOn(source), signal, onCount: onCount(0) }),
      destination.walk({ excluded: excludedOn(destination), signal, onCount: onCount(1), optional: true })
    ]);
    signal?.throwIfAborted();
    if (src.status === "rejected") throw new Error(`cannot read the source: ${src.reason.message}`);
    if (dst.status === "rejected") throw new Error(`cannot read the destination: ${dst.reason.message}`);
    for (const error of src.value.errors) line("err", `${job.name}: source: ${error}`);
    for (const error of dst.value.errors) line("err", `${job.name}: destination: ${error}`);

    // Titles this server must not have (see filter.js): nothing is copied for them, and a copy of one already
    // on this server's media drive is removed. The filter can be in the source's info.yaml or the copy's.
    let srcTree = src.value.tree;
    let dstTree = dst.value.tree;
    let heldBack = 0;
    let heldCopies = new Map(); // what is on the destination for held titles, to remove
    if (job.receiverLabel) {
      const heldOnSource = await titlesHeldBack(srcTree, job.receiverLabel, rel => readText(source, rel));
      const heldOnSourceNames = new Set([...heldOnSource].map(title => title.split("/").map(mapName ?? (n => n)).join("/")));
      const heldHere = await titlesHeldBack(dstTree, job.receiverLabel, rel => readText(destination, rel));
      const held = new Set([...heldOnSourceNames, ...heldHere]);
      heldBack = held.size;
      heldCopies = onlyTitles(dstTree, held);
      srcTree = withoutTitles(srcTree, heldOnSource);
      dstTree = withoutTitles(dstTree, held);
      if (held.size) line("header", `${job.name}: ${held.size} title${held.size === 1 ? "" : "s"} held back: their info.yaml has filter ${job.receiverLabel}: false`);
    }

    const plan = buildPlan(srcTree, dstTree, {
      del: job.del,
      caseInsensitive: destination.caseInsensitive,
      mapName,
      nameProblem: destination.windowsNames ? windowsNameProblem : undefined
    });
    let deletesSkipped = "";
    if (job.del) {
      if (src.value.errors.length || dst.value.errors.length) {
        deletesSkipped = "a folder could not be read, so the listing is incomplete";
      } else if (sourceIsEmpty && dstTree.size && !allowEmptySource) {
        deletesSkipped = "the source is empty but the destination is not (is its drive mounted?)";
      }
      if (deletesSkipped && plan.deletes.length) {
        line("err", `${job.name}: nothing is deleted: ${deletesSkipped}`);
        Object.assign(plan, { deletes: [], deleteFiles: 0, deleteBytes: 0 });
      }
    }
    // The copies of held titles, removed with the same care as deletes: not when a listing is incomplete.
    plan.heldDeletes = [];
    if (heldCopies.size) {
      const unsafe = src.value.errors.length || dst.value.errors.length || (sourceIsEmpty && !allowEmptySource);
      if (unsafe) {
        line("err", `${job.name}: held-back titles are not removed: a listing is incomplete or the source is empty`);
      } else {
        plan.heldDeletes = deletionOrder(heldCopies);
        const files = plan.heldDeletes.filter(item => !item.isDir).length;
        line("header", `${job.name}: remove ${files} file${files === 1 ? "" : "s"} of held-back titles from this server`);
      }
    }
    for (const { rel, reason } of plan.conflicts) line("err", `${job.name}/${rel}: left as it is: ${reason}`);
    Object.assign(summary, {
      skipped: plan.skipped, skippedBytes: plan.skippedBytes, conflicts: plan.conflicts.length, links: plan.links, deletesSkipped,
      heldBack
    });
    // Folders that can't be read are missing from the backup.
    const unread = src.value.errors.length;
    if (unread) summary.error = `${unread} source folder${unread === 1 ? "" : "s"} could not be read`;
    // Half-copied files of an earlier run. With only a part of the source listed, any of them may still be of use.
    const wanted = new Set(plan.copies.map(item => partName(job.name, item.dest, item)));
    const partials = await destination.partials().catch(() => []);
    plan.partialBytes = partials.reduce((sum, { name, size }) => sum + (wanted.has(name) ? size : 0), 0);
    const listedAll = folder === undefined && !src.value.errors.length && !sourceIsEmpty;
    const isStale = staleParts(job.name, listedAll ? wanted : null);
    if (listedAll && !dryRun && !job.dryRun) await status?.prune(job.name, job.destinationText, wanted);
    onCompared?.(job, groupDifferences(plan, destination), summary);
    return { job, summary, source, destination, plan, isStale, dryRun: dryRun || job.dryRun };
  }

  const scans = [];
  for (const [i, job] of jobs.entries()) {
    signal?.throwIfAborted();
    const row = scan.jobs[i];
    row.status = "scanning";
    scan.current = job.name;
    emit("scan", scan);
    line("header", `Scanning ${job.name}: ${job.sourceText} → ${job.destinationText}`);
    try {
      const result = await scanJob(job, summaries[i]);
      const { plan } = result;
      scans.push(result);
      Object.assign(row, {
        status: "scanned", filesToCopy: plan.copies.length, bytesToCopy: plan.copyBytes,
        filesToSkip: plan.skipped, filesToDelete: plan.deleteFiles
      });
      scan.filesToCopy += plan.copies.length;
      scan.bytesToCopy += plan.copyBytes;
      scan.filesToSkip += plan.skipped;
      scan.filesToDelete += plan.deleteFiles;
      scan.bytesToDelete += plan.deleteBytes;
      line("header", `${job.name}: copy ${files(plan.copies.length)} (${formatBytes(plan.copyBytes)}), skip ${plan.skipped}` +
        (job.del ? `, delete ${plan.deleteFiles} (${formatBytes(plan.deleteBytes)})` : "") +
        (plan.links ? `, ignore ${plan.links} link${plan.links === 1 ? "" : "s"}` : ""));
    } catch (error) {
      signal?.throwIfAborted();
      summaries[i].error = error.message;
      row.status = "error";
      scans.push({ job, summary: summaries[i] });
      line("err", `${job.name}: ${error.message}`);
    }
    scan.scanned += 1;
    scan.current = "";
    emit("scan", scan);
  }

  emit("preflight", { ...await checkSpace(scans), filesToCopy: scan.filesToCopy, bytesToCopy: scan.bytesToCopy });

  /* ---------- Copy and delete ---------- */

  const progress = new Progress(scans.filter(s => !s.plan || !s.dryRun), data => emit("progress", data));

  async function copyFile({ job, source, destination, summary }, item, state, worker) {
    let counted = 0;
    const opened = await source.open(item.rel);
    try {
      const part = partName(job.name, item.dest, opened);
      const keep = opened.size >= RESUME_MIN;
      const flushed = status?.done(job.destinationText, part);
      const from = await destination.resumeAt(part, opened.size, flushed);
      if (keep) {
        // What this run wrote before a lost connection may not have reached the disk yet.
        const done = item.resumedAt === undefined ? from : Math.min(from, flushed ?? 0);
        await status?.start({ job: job.name, file: item.dest, destination: job.destinationText, part, size: opened.size, done });
      }
      if (from) line("out", `resuming ${state.name}/${item.rel} at ${formatBytes(from)} of ${formatBytes(opened.size)}`);
      // Attempts only count while they get no further: a big file may need many over a bad connection.
      if (from > (item.resumedAt ?? 0)) item.attempts = 1;
      item.resumedAt = from;
      counted = from;
      progress.adjust(state, from);
      const chunks = async function* () {
        for await (const chunk of opened.read(from)) {
          signal?.throwIfAborted();
          yield chunk;
          counted += chunk.length;
          state.bytesCopied += chunk.length;
          progress.update();
        }
        if (counted !== opened.size) throw new Error(`got ${counted} of ${opened.size} bytes`);
      };
      progress.active.set(worker, `${state.name}/${item.rel}`);
      await destination.put(item.dest, chunks(), {
        mtime: item.mtime, part, from, keep,
        onFlushed: done => status?.update(job.destinationText, part, done)
      });
      await status?.remove(job.destinationText, part);
      summary.copied += 1;
      summary.copiedBytes += counted;
      state.filesDone += 1;
    } catch (error) {
      progress.adjust(state, -counted);
      throw error;
    } finally {
      progress.active.delete(worker);
      await opened.close();
    }
  }

  async function copyAll(run, state, changed) {
    const queue = run.plan.copies.values();
    let fatal = null;
    const work = async worker => {
      for (const item of queue) {
        for (item.attempts = 1; ; item.attempts++) {
          if (fatal || signal?.aborted) return;
          try {
            await copyFile(run, item, state, worker);
            changed.push(item.dest);
            line("out", `copied ${run.job.name}/${item.rel}`);
            progress.update();
            break;
          } catch (error) {
            if (signal?.aborted) return;
            line("err", `${run.job.name}/${item.rel}: ${error.message}`);
            if (FATAL_CODES.has(error.code)) {
              fatal ??= error;
              return;
            }
            if (item.attempts >= ATTEMPTS || FINAL_CODES.has(error.code)) {
              run.summary.failed += 1;
              break;
            }
            await Promise.all([run.source.recover(), run.destination.recover()]);
            await sleep(retryDelay * 2 ** (item.attempts - 1), signal).catch(() => {});
          }
        }
      }
    };
    await Promise.all(Array.from({ length: run.job.workers }, (_, i) => work(i)));
    signal?.throwIfAborted();
    if (fatal) throw fatal;
  }

  async function deleteAll({ job, plan, summary, destination }, changed) {
    for (const { dest, isDir } of [...plan.deletes, ...plan.heldDeletes]) {
      signal?.throwIfAborted();
      try {
        await destination.remove(dest, isDir);
        if (isDir) continue;
        summary.deleted += 1;
        changed.push(dest);
        line("out", `deleted ${job.name}/${dest}`);
      } catch (error) {
        if (FATAL_CODES.has(error.code)) throw error;
        // Usually a folder that still has excluded files in it.
        line("err", `could not delete ${job.name}/${dest}: ${error.message}`);
      }
    }
  }

  async function execute(run, state) {
    const { job, plan, summary, destination } = run;
    const changed = [];
    state.status = "running";
    progress.update(true);
    line("header", `Copying ${job.name}…`);
    try {
      await destination.prepare(run.isStale);
      try {
        if (job.deleteFirst) await deleteAll(run, changed);
        for (const { dest } of plan.mkdirs) {
          signal?.throwIfAborted();
          await destination.mkdir(dest).catch(error => {
            if (FATAL_CODES.has(error.code)) throw error;
            line("err", `${job.name}/${dest}/: ${error.message}`);
            summary.failed += 1;
          });
        }
        await copyAll(run, state, changed);
        // Last, as writing into a folder changes its time.
        for (const { dest, mtime } of plan.mkdirs.toReversed()) await destination.setTime(dest, mtime).catch(() => {});
        if (!job.deleteFirst) {
          if (summary.failed && plan.deletes.length) {
            summary.deletesSkipped = "some files could not be copied";
            line("err", `${job.name}: nothing is deleted: ${summary.deletesSkipped}`);
          } else {
            await deleteAll(run, changed);
          }
        }
      } finally {
        await destination.cleanup().catch(() => {}); // the next run does it
        await status?.save();
      }
      Object.assign(summary, { filesAfter: plan.filesAfter, bytesAfter: plan.bytesAfter });
      if (job.del && !summary.deletesSkipped) {
        summary.filesAfter -= plan.deleteFiles;
        summary.bytesAfter -= plan.deleteBytes;
      }
      if (summary.failed) summary.error ||= `${files(summary.failed)} could not be copied`;
    } catch (error) {
      if (!signal?.aborted) summary.error = error.message;
      if (signal?.aborted || FATAL_CODES.has(error.code)) throw error;
      line("err", `${job.name}: ${error.message}`);
    } finally {
      summary.ok = !summary.error && !signal?.aborted;
      state.status = summary.ok ? "done" : "error";
      progress.update(true);
      await onJobDone?.(job, summary, changed);
    }
  }

  let copying = 0;
  for (const run of scans) {
    signal?.throwIfAborted();
    if (run.plan && run.dryRun) {
      run.summary.dryRun = true;
      run.summary.ok = !run.summary.error;
      for (const { rel, size } of run.plan.copies) line("out", `would copy ${run.job.name}/${rel} (${formatBytes(size)})`);
      for (const { dest, isDir } of [...run.plan.deletes, ...run.plan.heldDeletes]) line("out", `would delete ${run.job.name}/${dest}${isDir ? "/" : ""}`);
      continue;
    }
    const state = progress.jobs[copying++];
    if (run.plan) await execute(run, state);
  }
  return summaries;

  /** Whether everything fits: jobs that write to the same drive or host share its space. */
  async function checkSpace(all) {
    const places = new Map();
    for (const { job, plan, destination, dryRun: dry } of all) {
      if (!plan) continue;
      const free = await destination.free().catch(() => null);
      if (free == null) continue;
      const id = destination.place ?? job.destination.host;
      const place = places.get(id) ?? { place: id, free, needed: 0, freed: 0, dryRun: true };
      place.dryRun &&= dry;
      place.needed += plan.copyBytes - plan.partialBytes;
      if (job.deleteFirst) place.needed -= plan.deleteBytes;
      else place.freed += plan.deleteBytes;
      places.set(id, place);
    }
    const tooSmall = [...places.values()].filter(p => p.needed > p.free);
    for (const p of tooSmall) {
      line("err", `${p.place}: needs ${formatBytes(p.needed)}, but only ${formatBytes(p.free)} is free.` +
        (p.freed ? ` The ${formatBytes(p.freed)} to delete is freed only after copying; "delete first" changes that.` : ""));
    }
    return { fits: !tooSmall.length, tooSmall };
  }
}
