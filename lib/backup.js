// Backup tab: copy folders between the media drive and USB drives.
// Ported from the standalone backup-web app. Mounted at /api/backup.
import express from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import {
  folderPlanSummary,
  initialProgress,
  isAbortError,
  planJob,
  runPlan,
  summarizePlan
} from "./copy-engine.js";
import { decodeFatName, encodeFatName, isFatType } from "./fat-names.js";

const execFileP = promisify(execFile);

const BACKUP_LOG = "backup.log";
const DIRECTIONS = new Set(["to-usb", "from-usb"]);
// Finished jobs stay replayable for a while, then are dropped.
const JOB_TTL_MS = 60 * 60 * 1000;

const normalizeDirection = value => (DIRECTIONS.has(value) ? value : "to-usb");

// A single path segment: no slashes, no traversal. Every drive/folder name
// from the client is checked with this AND against the real on-disk listing.
function isSafeSegment(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\0")
  );
}

const isSafeDeviceName = name => typeof name === "string" && /^sd[a-z]+\d+$/.test(name);

async function isMountpoint(dir) {
  try {
    await execFileP("mountpoint", ["-q", dir]);
    return true;
  } catch {
    return false;
  }
}

// Disk usage for a mountpoint, via df. Returns null if unavailable.
async function diskUsage(dir) {
  try {
    const { stdout } = await execFileP("df", ["-B1", "--output=size,used,avail", dir], {
      timeout: 5000,
      killSignal: "SIGKILL"
    });
    const line = stdout.trim().split("\n")[1] || "";
    const [size, used, avail] = line.trim().split(/\s+/).map(n => parseInt(n, 10));
    if ([size, used, avail].some(Number.isNaN)) return null;
    return { size, used, avail };
  } catch {
    return null;
  }
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function folderSizeStr(n) {
  if (n == null || Number.isNaN(n)) return "0B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  if (i === 0) return `${Math.round(v)}B`;
  return `${v.toFixed(2)}${units[i]}`;
}

// Size of a directory in bytes, via du. Returns null on error/timeout.
// du walks the whole tree and can hang on large or stale USB mounts.
async function dirSize(dir) {
  try {
    const { stdout } = await execFileP("du", ["-sb", dir], { timeout: 8000, killSignal: "SIGKILL" });
    const bytes = parseInt(stdout.trim().split(/\s+/)[0], 10);
    return Number.isNaN(bytes) ? null : bytes;
  } catch {
    return null;
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]);
}

function parseUdevProps(text) {
  const props = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    props[line.slice(0, i)] = line.slice(i + 1);
  }
  return props;
}

async function udevProps(devPath) {
  // By its /sys path: in Docker the host's /dev nodes aren't visible, but /sys is.
  const { stdout } = await execFileP("udevadm", ["info", "--query=property", `--path=/sys/class/block/${path.basename(devPath)}`]);
  return parseUdevProps(stdout);
}

function isUsbDevice(props, tran) {
  return tran === "usb" || props.ID_BUS === "usb" || Boolean(props.ID_USB_DRIVER) || Boolean(props.ID_USB_TYPE);
}

function mountNameFromFs({ label, uuid, device }) {
  let name = (label || "").trim();
  if (!name) name = uuid ? `usb-${uuid}` : `usb-${device}`;
  return name.replace(/[ /]/g, "_");
}

function flattenLsblk(devices, parentTran = null, out = []) {
  for (const d of devices || []) {
    const tran = d.tran || parentTran;
    out.push({ ...d, tran });
    if (d.children?.length) flattenLsblk(d.children, tran, out);
  }
  return out;
}

async function sourceOf(dir) {
  try {
    const { stdout } = await execFileP("findmnt", ["-n", "-o", "SOURCE", "--target", dir]);
    return stdout.trim();
  } catch {
    return "";
  }
}

async function fsTypeOf(dir) {
  const { stdout } = await execFileP("findmnt", ["-n", "-o", "FSTYPE", "--target", dir]);
  return stdout.trim();
}

function execErrorMessage(err) {
  const stderr = (err.stderr || "").toString().trim();
  const stdout = (err.stdout || "").toString().trim();
  return stderr || stdout || err.message;
}

function systemctlHelperError(detail, kind) {
  if (/not found|not loaded/i.test(detail)) {
    return `${kind} helper is not installed. Run sudo auto_usb/set-up.sh.`;
  }
  if (/interactive authentication|access denied|not authorized|permission denied/i.test(detail)) {
    return `Cannot start the USB ${kind} service. Run sudo auto_usb/set-up.sh to install the polkit rule.`;
  }
  return null;
}

async function startSystemUnit(template, instance, kind) {
  const { stdout } = await execFileP("systemd-escape", ["--template", template, instance]);
  const unit = stdout.trim();
  try {
    await execFileP("systemctl", [kind === "mount" ? "restart" : "start", unit]);
  } catch (err) {
    const detail = execErrorMessage(err);
    throw new Error(systemctlHelperError(detail, kind) || detail);
  }
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseBackupLog(text) {
  const byFolder = new Map();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj.folder === "string") byFolder.set(obj.folder, obj);
    } catch {
      // a bad line shouldn't block the rest of the log
    }
  }
  return byFolder;
}

async function readBackupLog(base) {
  try {
    return parseBackupLog(await fsp.readFile(path.join(base, BACKUP_LOG), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return new Map();
    throw err;
  }
}

async function writeFolderLog(base, entry) {
  const logPath = path.join(base, BACKUP_LOG);
  const byFolder = await readBackupLog(base);
  byFolder.set(entry.folder, {
    timestamp: new Date().toISOString(),
    folder: entry.folder,
    files_copied: entry.files_copied,
    files_after: entry.files_after,
    folder_size: entry.folder_size,
    folder_size_str: folderSizeStr(entry.folder_size)
  });
  const body = [...byFolder.values()].map(row => JSON.stringify(row)).join("\n") + "\n";
  const tmp = `${logPath}.tmp`;
  await fsp.writeFile(tmp, body, "utf8");
  await fsp.rename(tmp, logPath);
}

/**
 * @param {object} options
 * @param {string} options.sourceBase  folders copied to / from USB live here
 * @param {string} options.mountBase   USB drives are mounted one per sub-directory here
 * @param {Function} [options.onFilesRestored]  told which files a copy from USB wrote or deleted (full paths)
 * @param {Function} [options.lockFolders]  (folders, signal) => release: keeps others out of folders being restored
 */
export function createBackupRouter({ sourceBase: SOURCE_BASE, mountBase: MOUNT_BASE, onFilesRestored, lockFolders }) {
  const router = express.Router();
  const jobs = new Map();

  async function resolveUsbDrive(drive) {
    if (!isSafeSegment(drive)) return { error: "Invalid drive name", status: 400 };
    const usbBase = path.join(MOUNT_BASE, drive);
    if (path.resolve(usbBase) === path.resolve(SOURCE_BASE)) {
      return { error: "USB drive cannot be the media source", status: 400 };
    }
    if (!(await isMountpoint(usbBase))) {
      return { error: `${usbBase} is not a mounted drive`, status: 400 };
    }
    return { usbBase };
  }

  async function resolveCopyBases({ direction, drive }) {
    const usb = await resolveUsbDrive(drive);
    if (usb.error) return usb;
    return direction === "from-usb"
      ? { sourceBase: usb.usbBase, destBase: SOURCE_BASE, usbBase: usb.usbBase }
      : { sourceBase: SOURCE_BASE, destBase: usb.usbBase, usbBase: usb.usbBase };
  }

  async function listDrives() {
    const sourcePath = path.resolve(SOURCE_BASE);
    const sourceDev = await sourceOf(SOURCE_BASE);
    const listed = [];
    const seenDev = new Set();

    const entries = await fsp.readdir(MOUNT_BASE, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(MOUNT_BASE, e.name);
      if (path.resolve(full) === sourcePath) continue;
      if (!(await isMountpoint(full))) continue;
      const device = (await sourceOf(full)).replace(/^\/dev\//, "");
      const usage = await diskUsage(full);
      listed.push({
        name: e.name,
        path: full,
        mounted: true,
        usage,
        device: isSafeDeviceName(device) ? device : null,
        size: usage?.size ?? null
      });
      if (device) seenDev.add(device);
    }

    const { stdout } = await execFileP("lsblk", ["-J", "-b", "-o", "NAME,PATH,TYPE,FSTYPE,LABEL,UUID,MOUNTPOINT,TRAN,SIZE,PKNAME"]);
    for (const d of flattenLsblk(JSON.parse(stdout).blockdevices || [])) {
      if (!isSafeDeviceName(d.name) || seenDev.has(d.name)) continue;
      if (sourceDev && d.path && path.resolve(d.path) === path.resolve(sourceDev)) continue;

      let props;
      try {
        props = await udevProps(d.path || `/dev/${d.name}`);
      } catch {
        continue;
      }
      if (!isUsbDevice(props, d.tran)) continue;
      if (props.ID_FS_USAGE && props.ID_FS_USAGE !== "filesystem") continue;
      if (!props.ID_FS_TYPE && !d.fstype) continue;
      if (d.mountpoint) continue;

      const name = mountNameFromFs({
        label: props.ID_FS_LABEL || d.label,
        uuid: props.ID_FS_UUID || d.uuid,
        device: d.name
      });
      if (!isSafeSegment(name)) continue;
      listed.push({ name, path: null, mounted: false, usage: null, device: d.name, size: Number.isFinite(d.size) ? d.size : null });
    }

    listed.sort((a, b) => (a.mounted !== b.mounted ? (a.mounted ? -1 : 1) : a.name.localeCompare(b.name)));
    return listed;
  }

  async function mountDevice(device) {
    if (!isSafeDeviceName(device)) throw httpError(400, "Invalid device name");
    const src = `/dev/${device}`;
    const sourceDev = await sourceOf(SOURCE_BASE);
    if (sourceDev && path.resolve(sourceDev) === path.resolve(src)) throw httpError(400, "Cannot mount the source");
    let props;
    try {
      props = await udevProps(src);
    } catch {
      throw httpError(404, `${src} was not found`);
    }
    if (!isUsbDevice(props, null)) throw httpError(400, "Not a USB drive");
    if (!props.ID_FS_TYPE) throw httpError(400, "No filesystem on this partition");

    await startSystemUnit("usb-mount@.service", device, "mount");
    try {
      await execFileP("findmnt", ["--source", src]);
    } catch {
      throw new Error(`Mount of ${device} did not complete`);
    }
  }

  async function unmountPath(dir) {
    const name = path.basename(dir);
    await startSystemUnit("usb-unmount@.service", name, "unmount");
    if (await isMountpoint(dir)) throw new Error(`Unmount of ${name} did not complete`);
  }

  // ── Jobs ────────────────────────────────────────────────────────────────
  // A job buffers its output so a client can (re)connect to the SSE stream and catch up.

  function newJob({ drive, folders, del, direction }) {
    const job = {
      id: crypto.randomUUID(),
      drive,
      folders,
      del,
      direction,
      status: "running", // running | done | error | cancelled
      lines: [],
      clients: new Set(),
      abort: new AbortController(),
      preflight: null,
      scan: null,
      progress: null,
      createdAt: Date.now()
    };
    jobs.set(job.id, job);
    return job;
  }

  function emit(job, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (event === "line") job.lines.push(data);
    if (event === "preflight") job.preflight = data;
    if (event === "scan") job.scan = data;
    if (event === "progress") job.progress = data;
    for (const client of job.clients) client.write(payload);
  }

  function finishJob(job, status) {
    if (job.status !== "running") return;
    job.status = status;
    emit(job, "done", { status });
    for (const client of job.clients) client.end();
    job.clients.clear();
    setTimeout(() => jobs.delete(job.id), JOB_TTL_MS).unref();
  }

  async function runJob(job) {
    const bases = await resolveCopyBases({ direction: job.direction, drive: job.drive });
    if (bases.error) throw new Error(bases.error);
    const { sourceBase, destBase, usbBase } = bases;
    const signal = job.abort.signal;
    const line = (type, text) => emit(job, "line", { type, text });

    const scan = {
      phase: "scanning",
      current: "",
      scanned: 0,
      total: job.folders.length,
      filesToCopy: 0,
      bytesToCopy: 0,
      filesToSkip: 0,
      filesToDelete: 0,
      bytesToDelete: 0,
      folders: job.folders.map(name => ({
        name,
        status: "pending",
        filesToCopy: null,
        bytesToCopy: null,
        filesToSkip: null,
        filesToDelete: null
      }))
    };

    emit(job, "scan", scan);
    line("header", `Scanning ${sourceBase} → ${destBase}…`);

    const mapName = !isFatType(await fsTypeOf(usbBase))
      ? undefined
      : job.direction === "from-usb"
        ? decodeFatName
        : encodeFatName;

    const plan = await planJob({
      mapName,
      sourceBase,
      destBase,
      folders: job.folders,
      del: job.del,
      signal,
      onSpecial: ({ folder, rel, kind, side }) => line("err", `Skipping ${kind} (${side}): ${folder}/${rel}`),
      onFolderStart: name => {
        scan.current = name;
        const row = scan.folders.find(f => f.name === name);
        if (row) row.status = "scanning";
        emit(job, "scan", scan);
        line("header", `Scanning ${name}…`);
      },
      onFolder: (folder, totals) => {
        const summary = folderPlanSummary(folder);
        Object.assign(scan, totals);
        scan.scanned += 1;
        scan.current = "";
        const row = scan.folders.find(f => f.name === folder.name);
        if (row) Object.assign(row, summary, { status: "scanned" });
        emit(job, "scan", scan);
        line(
          "header",
          `${folder.name}: copy ${summary.filesToCopy} file${summary.filesToCopy === 1 ? "" : "s"} ` +
            `(${fmtBytes(summary.bytesToCopy)}), skip ${summary.filesToSkip}` +
            (job.del ? `, delete ${summary.filesToDelete}` : "")
        );
      }
    });
    scan.phase = "done";
    emit(job, "scan", scan);

    const usage = await diskUsage(destBase);
    const summary = summarizePlan(plan);
    summary.avail = usage?.avail ?? null;
    summary.fits = usage?.avail == null ? null : plan.bytesToCopy <= usage.avail;

    emit(job, "preflight", summary);
    line(
      "header",
      `Plan: copy ${plan.filesToCopy} file${plan.filesToCopy === 1 ? "" : "s"} ` +
        `(${fmtBytes(plan.bytesToCopy)}), skip ${plan.filesToSkip}` +
        (job.del ? `, delete ${plan.filesToDelete}` : "")
    );
    if (summary.fits === false) {
      line("err", `Need ${plan.bytesToCopy} bytes but only ${usage.avail} free on the destination.`);
    }

    emit(job, "progress", initialProgress(plan));

    let filesFailed;
    try {
      ({ filesFailed } = await runPlan(plan, {
        signal,
        onProgress: p => emit(job, "progress", p),
        onFile: ({ action, folder, file, message }) => {
          if (action === "copy") line("out", `copied ${folder}/${file}`);
          else if (action === "delete") line("out", `deleted ${folder}/${file}`);
          else if (action === "skip") line("out", `${folder}: ${message}`);
          else if (action === "error") line("err", `${folder}/${file}: ${message}`);
          else line("out", message || `${action} ${folder}/${file}`);
        },
        onFolderDone: async entry => {
          try {
            // Always log on the USB drive so history stays with the removable media.
            await writeFolderLog(usbBase, entry);
            line("out", `logged ${entry.folder} → ${BACKUP_LOG}`);
          } catch (err) {
            line("err", `Failed to write ${BACKUP_LOG}: ${err.message}`);
          }
        }
      }));
    } finally {
      // Also after a cancel or a failure, for the files already copied. Not waited for: the copy itself is over.
      if (job.direction === "from-usb") {
        const files = plan.folders.flatMap(f => [...f.copies, ...f.deletes].map(item => item.dest));
        Promise.resolve(onFilesRestored?.(files)).catch(err => console.warn(`[backup] after restore: ${err.message}`));
      }
    }

    if (filesFailed) {
      line("err", `Finished, but ${filesFailed} file${filesFailed === 1 ? "" : "s"} could not be copied (see above).`);
      finishJob(job, "error");
      return;
    }
    line("header", "Done.");
    finishJob(job, "done");
  }

  // ── Routes ──────────────────────────────────────────────────────────────

  router.get("/config", (req, res) => {
    res.json({ sourceBase: SOURCE_BASE, mountBase: MOUNT_BASE });
  });

  // USB drives: mounted under MOUNT_BASE, plus unmounted USB partitions.
  router.get("/drives", async (req, res) => {
    try {
      res.json({ mountBase: MOUNT_BASE, drives: await listDrives() });
    } catch (err) {
      res.status(500).json({ error: `Cannot list drives: ${err.message}` });
    }
  });

  router.post("/drives/:device/mount", async (req, res) => {
    try {
      await mountDevice(req.params.device);
      res.json({ ok: true, device: req.params.device });
    } catch (err) {
      res.status(err.status || 500).json({
        error: err.status ? err.message : `Cannot mount ${req.params.device}: ${err.message}`
      });
    }
  });

  router.post("/drives/:drive/unmount", async (req, res) => {
    const usb = await resolveUsbDrive(req.params.drive);
    if (usb.error) return res.status(usb.status).json({ error: usb.error });
    const busy = [...jobs.values()].some(j => j.status === "running" && j.drive === req.params.drive);
    if (busy) return res.status(409).json({ error: "Cannot unmount while a copy involving this drive is running" });
    try {
      await unmountPath(usb.usbBase);
      res.json({ ok: true, drive: req.params.drive });
    } catch (err) {
      res.status(500).json({ error: `Cannot unmount ${req.params.drive}: ${err.message}` });
    }
  });

  // Backup history kept in backup.log on the USB drive.
  router.get("/drives/:drive/history", async (req, res) => {
    const usb = await resolveUsbDrive(req.params.drive);
    if (usb.error) return res.status(usb.status).json({ error: usb.error });
    try {
      const entries = [...(await readBackupLog(usb.usbBase)).values()].sort(
        (a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0)
      );
      res.json({ drive: req.params.drive, entries });
    } catch (err) {
      res.status(500).json({ error: `Cannot read ${BACKUP_LOG}: ${err.message}` });
    }
  });

  // Folders in the copy source: SOURCE_BASE (to-usb) or the selected drive (from-usb).
  router.get("/folders", async (req, res) => {
    const direction = normalizeDirection(req.query.direction);
    const drive = typeof req.query.drive === "string" ? req.query.drive : "";

    let base = SOURCE_BASE;
    if (direction === "from-usb") {
      if (!isSafeSegment(drive)) return res.status(400).json({ error: "Select a USB drive first" });
      const usb = await resolveUsbDrive(drive);
      if (usb.error) return res.status(usb.status).json({ error: usb.error });
      base = usb.usbBase;
    }

    try {
      const stat = await withTimeout(fsp.stat(base).catch(() => null), 5000, `Timed out stating ${base}`);
      if (!stat || !stat.isDirectory()) return res.status(404).json({ error: `Source ${base} not found` });
      const entries = await withTimeout(fsp.readdir(base, { withFileTypes: true }), 8000, `Timed out reading ${base}`);
      const dirs = entries.filter(e => e.isDirectory());
      // No du for USB → media: walking large or stale USB trees hung this endpoint.
      const folders =
        direction === "from-usb"
          ? dirs.map(e => ({ name: e.name, size: null }))
          : await Promise.all(dirs.map(async e => ({ name: e.name, size: await dirSize(path.join(base, e.name)) })));
      folders.sort((a, b) => a.name.localeCompare(b.name));

      res.json({
        sourceBase: base,
        direction,
        folders,
        destBase: direction === "from-usb" ? SOURCE_BASE : null,
        destUsage: direction === "from-usb" ? await diskUsage(SOURCE_BASE) : null
      });
    } catch (err) {
      res.status(/timed out/i.test(err.message) ? 504 : 500).json({ error: `Cannot read ${base}: ${err.message}` });
    }
  });

  // Copy jobs that are still running.
  router.get("/copy", (req, res) => {
    const running = [...jobs.values()]
      .filter(j => j.status === "running")
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(({ id, drive, folders, del, direction, status, createdAt }) => ({ id, drive, folders, del, direction, status, createdAt }));
    res.json({ jobs: running });
  });

  router.post("/copy", async (req, res) => {
    const { drive, folders, del } = req.body || {};
    const direction = normalizeDirection(req.body?.direction);

    if (!isSafeSegment(drive)) return res.status(400).json({ error: "Invalid drive name" });
    if (!Array.isArray(folders) || folders.length === 0) return res.status(400).json({ error: "No folders selected" });
    if (!folders.every(isSafeSegment)) return res.status(400).json({ error: "Invalid folder name in selection" });

    // Re-check against the real filesystem: the drive must be a live mount and
    // every folder must exist in the source.
    const bases = await resolveCopyBases({ direction, drive });
    if (bases.error) return res.status(bases.status).json({ error: bases.error });
    for (const folder of folders) {
      const s = await fsp.stat(path.join(bases.sourceBase, folder)).catch(() => null);
      if (!s || !s.isDirectory()) return res.status(400).json({ error: `Source folder not found: ${folder}` });
    }

    const job = newJob({ drive, folders, del: !!del, direction });
    res.json({ jobId: job.id });
    const run = async () => {
      const release = direction === "from-usb"
        ? await lockFolders?.(folders.map(f => path.join(SOURCE_BASE, f)), job.abort.signal)
        : null;
      try {
        await runJob(job);
      } finally {
        release?.();
      }
    };
    run().catch(err => {
      if (isAbortError(err) || job.abort.signal.aborted) {
        emit(job, "line", { type: "header", text: "Cancelled." });
        finishJob(job, "cancelled");
        return;
      }
      emit(job, "line", { type: "err", text: `Job crashed: ${err.message}` });
      finishJob(job, "error");
    });
  });

  router.post("/copy/:id/cancel", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (job.status !== "running") return res.json({ jobId: job.id, status: job.status });
    job.abort.abort();
    res.json({ jobId: job.id, status: "cancelling" });
  });

  // SSE stream of a job: replays what already happened, then follows it live.
  router.get("/copy/:id/stream", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).end();

    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.flushHeaders();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    if (job.scan) send("scan", job.scan);
    if (job.preflight) send("preflight", job.preflight);
    if (job.progress) send("progress", job.progress);
    for (const line of job.lines) send("line", line);
    if (job.status !== "running") {
      send("done", { status: job.status });
      return res.end();
    }
    job.clients.add(res);
    req.on("close", () => job.clients.delete(res));
  });

  return router;
}
