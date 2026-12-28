// The Backup tab's API, mounted at /api/backup. Every backup is a config file, and only what is
// in one can be run. Its sources and destinations are folders on the media drive, on a USB drive,
// or on another computer over SSH.
import express from "express";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isFatType } from "../fat-names.js";
import { JsonStore } from "../store.js";
import { isWithin, parseConfig, parseLocation, updateConfigText } from "./config.js";
import { createDrives, diskUsage, driveProblem, fsTypeOf, httpError, isSafeSegment, readBackupLog, writeFolderLog } from "./drives.js";
import { runJobs } from "./engine.js";
import { LocalFolder } from "./local.js";
import { RemoteFolder, SshHost } from "./remote.js";
import { createKey, pendingHostKeyList, resolveTarget, setTrustedHostsFile, trustHostKey } from "./ssh.js";
import { CopyStatus } from "./status.js";

// A finished run stays replayable for a while.
const RUN_TTL_MS = 60 * 60 * 1000;
const CONFIG_FILE = /^(.+)\.ya?ml$/;
const CONFIG_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,79}$/u;

/**
 * @param {object} options
 * @param {string} options.sourceBase  the media drive
 * @param {string} options.mountBase   USB drives are mounted one per folder here
 * @param {string} options.configDir   the config files
 * @param {string} options.dataDir     where the last run of each is remembered, and how far half-copied files are (status.yaml)
 * @param {Function} [options.onMediaChanged]  told which files on the media drive were written or deleted (full paths)
 * @param {Function} [options.lockFolders]  (folders, signal) => release: keeps others out of media folders being written
 * @param {string} [options.serverLabel]  this server's label (SERVER_LABEL): titles filtered out for it are not copied into the media drive
 */
export async function createBackupRouter({ sourceBase, mountBase, configDir, dataDir, onMediaChanged, lockFolders, serverLabel = null }) {
  const router = express.Router();
  const drives = createDrives({ sourceBase, mountBase });
  const lastRuns = await new JsonStore(path.join(dataDir, "backup-runs.json"), {}).load();
  const copyStatus = await new CopyStatus(path.join(dataDir, "status.yaml")).load();
  const runs = new Map();
  const media = { kind: "local", path: path.resolve(sourceBase) };
  const mounts = { kind: "local", path: path.resolve(mountBase) };
  await fsp.mkdir(configDir, { recursive: true });
  setTrustedHostsFile(path.join(dataDir, "known_hosts"));

  const runningRun = () => [...runs.values()].find(run => run.status === "running");

  /* ---------- Folders ---------- */

  /** Where a local folder is: { base, drive } (drive: the USB drive's name, or null). Throws for any other place. */
  function placeOf(location) {
    if (isWithin(location, media)) return { base: media.path, drive: null };
    if (isWithin(location, mounts)) {
      const [drive] = path.relative(mounts.path, location.path).split(path.sep);
      if (drive) return { base: path.join(mounts.path, drive), drive };
    }
    throw new Error(`${location.path} must be in ${media.path} or on a USB drive in ${mounts.path}`);
  }

  async function openLocal(location) {
    const { base, drive } = placeOf(location);
    // Without its drive, the mount point is an ordinary folder on the system disk.
    const guard = async () => {
      const problem = drive && await driveProblem(base);
      if (problem) throw new Error(problem);
    };
    await guard();
    return new LocalFolder(location.path, {
      guard,
      fat: isFatType(await fsTypeOf(base)),
      free: async () => (await diskUsage(base))?.avail ?? null,
      place: drive || base,
      isDriveRoot: location.path === base
    });
  }

  /** Opens the locations of a run; hosts are connected to once. */
  function opener(ssh, signal) {
    const hosts = new Map();
    const open = async location => {
      if (location.kind === "local") return openLocal(location);
      const { user, host, port } = resolveTarget(location);
      const id = `${user}@${host}:${port}`;
      if (!hosts.has(id)) hosts.set(id, new SshHost(location, ssh, signal));
      return new RemoteFolder(hosts.get(id), location.path);
    };
    return { open, close: () => hosts.forEach(host => host.close()) };
  }

  const sides = job => [job.source, job.destination];
  const drivesOf = jobs => new Set(jobs.flatMap(sides).filter(s => s.kind === "local").map(s => placeOf(s).drive).filter(Boolean));

  /* ---------- Config files ---------- */

  function checkName(name) {
    if (!CONFIG_NAME.test(name || "") || /[. ]$/.test(name)) {
      throw httpError(400, "A backup's name has letters, digits, spaces, dots, dashes and underscores");
    }
    return name;
  }

  async function configFile(name) {
    checkName(name);
    const files = await fsp.readdir(configDir);
    const file = files.find(f => CONFIG_FILE.exec(f)?.[1] === name);
    if (!file) throw httpError(404, `There is no backup config named "${name}"`);
    return path.join(configDir, file);
  }

  function parse(text) {
    const config = parseConfig(text);
    const errors = [];
    for (const job of config.jobs) {
      for (const side of sides(job)) {
        try {
          if (side.kind === "local") placeOf(side);
        } catch (error) {
          errors.push(`job ${job.name}: ${error.message}`);
        }
      }
    }
    if (errors.length) throw new Error(errors.join("\n"));
    return config;
  }

  // Each backup can have an SSH key of its own. Only its public half is ever sent to the browser.
  const keyFile = name => path.join(dataDir, "ssh-keys", checkName(name));
  const publicKey = name => fsp.readFile(`${keyFile(name)}.pub`, "utf8").then(text => text.trim(), error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });

  async function describe(name) {
    const text = await fsp.readFile(await configFile(name), "utf8");
    const lastRun = lastRuns.data[name] ?? null;
    const sshKey = await publicKey(name);
    try {
      const { spec, jobs } = parse(text);
      return {
        name, text, spec, lastRun, sshKey, error: "",
        jobs: jobs.map(job => ({
          name: job.name, source: job.sourceText, destination: job.destinationText,
          del: job.del, deleteFirst: job.deleteFirst, dryRun: job.dryRun, workers: job.workers, exclude: job.exclude,
          drives: [...drivesOf([job])],
          hosts: sides(job).filter(s => s.kind === "ssh").map(s => (s.user ? `${s.user}@${s.host}` : s.host))
        }))
      };
    } catch (error) {
      return { name, text, spec: null, lastRun, sshKey, error: error.message, jobs: [] };
    }
  }

  /* ---------- Runs ---------- */

  // A run keeps its output, so that a page can (re)connect to the stream and catch up.
  function emit(run, event, data) {
    if (event === "line") run.lines.push(data);
    else run.state[event] = data;
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of run.clients) client.write(message);
  }

  function finish(run, status) {
    run.status = status;
    emit(run, "done", { status });
    for (const client of run.clients) client.end();
    run.clients.clear();
    setTimeout(() => runs.delete(run.id), RUN_TTL_MS).unref();
  }

  async function onJobDone(run, job, summary, changed) {
    const line = (type, text) => emit(run, "line", { type, text });
    run.results.push(summary);
    // One folder says nothing about the whole.
    if (summary.ok && run.folder === undefined) {
      // The history stays with the drive.
      for (const drive of drivesOf([job])) {
        try {
          await writeFolderLog(path.join(mounts.path, drive), {
            folder: job.name, files_copied: summary.copied, files_after: summary.filesAfter, folder_size: summary.bytesAfter
          });
        } catch (error) {
          line("err", `Could not write the history on ${drive}: ${error.message}`);
        }
      }
    }
    if (changed.length && isWithin(job.destination, media)) {
      const files = changed.map(rel => path.join(job.destination.path, rel));
      // Not waited for: the copy itself is over.
      Promise.resolve(onMediaChanged?.(files)).catch(error => console.warn(`[backup] after a copy: ${error.message}`));
    }
  }

  async function execute(run, config) {
    const { signal } = run.abort;
    const { open, close } = opener({ ...config.ssh, ownKey: keyFile(run.config) }, signal);
    const line = (type, text) => emit(run, "line", { type, text });
    let status = "error";
    let release;
    try {
      // Copies into this server's media drive follow its filter; copies onto USB drives or to other computers don't.
      const jobs = config.jobs.map(job => ({ ...job, receiverLabel: serverLabel && isWithin(job.destination, media) ? serverLabel : null }));
      const written = jobs.filter(job => !run.dryRun && !job.dryRun && isWithin(job.destination, media)).map(job => job.destination.path);
      if (written.length) release = await lockFolders?.(written, signal);
      const summaries = await runJobs(jobs, {
        open, signal, status: copyStatus, dryRun: run.dryRun, allowEmptySource: run.allowEmptySource,
        emit: (event, data) => emit(run, event, data),
        folder: run.folder,
        onCompared: (job, folders, { deletesSkipped }) => {
          if (run.dryRun) run.differences.push({ name: job.name, folders, deletesSkipped, canSync: !job.dryRun });
        },
        onJobDone: (...args) => onJobDone(run, ...args)
      });
      run.results = summaries;
      const failed = summaries.filter(s => !s.ok);
      status = failed.length ? "error" : "done";
      if (failed.length) line("err", `Finished with errors in: ${failed.map(s => s.name).join(", ")}.`);
      else line("header", run.dryRun ? "Preview done. Nothing was changed." : "Done.");
    } catch (error) {
      if (signal.aborted) {
        status = "cancelled";
        line("header", "Cancelled.");
      } else {
        line("err", `Stopped: ${error.message}`);
      }
    } finally {
      release?.();
      close();
    }
    if (!run.dryRun && run.folder === undefined) {
      const sum = key => run.results.reduce((total, s) => total + s[key], 0);
      lastRuns.data[run.config] = {
        finishedAt: new Date().toISOString(), status, jobs: run.jobs, partial: run.partial,
        copied: sum("copied"), copiedBytes: sum("copiedBytes"), skipped: sum("skipped"), deleted: sum("deleted"),
        failed: sum("failed"), conflicts: sum("conflicts"), errors: run.results.filter(s => s.error).map(s => `${s.name}: ${s.error}`)
      };
      await lastRuns.save().catch(error => console.warn(`[backup] saving the last run: ${error.message}`));
    }
    finish(run, status);
  }

  /* ---------- Routes ---------- */

  const route = handler => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message });
    }
  };

  router.get("/config", (req, res) => res.json({ sourceBase: media.path, mountBase: mounts.path }));

  router.get("/configs", route(async (req, res) => {
    const names = (await fsp.readdir(configDir)).map(f => CONFIG_FILE.exec(f)?.[1]).filter(name => name && CONFIG_NAME.test(name));
    const unique = [...new Set(names)].sort((a, b) => a.localeCompare(b));
    res.json({ configs: await Promise.all(unique.map(describe)) });
  }));

  // Save a config: { spec } from the form, or { text } as written. `create`: it must be a new one.
  router.put("/configs/:name", route(async (req, res) => {
    const name = checkName(req.params.name);
    const { spec, text, create } = req.body || {};
    const existing = await configFile(name).catch(error => {
      if (error.status === 404) return null;
      throw error;
    });
    if (create && existing) throw httpError(409, `There already is a backup named "${name}"`);
    if (runningRun()?.config === name) throw httpError(409, "This backup is running");
    let content = text;
    try {
      if (typeof content !== "string") {
        if (!spec || typeof spec !== "object") throw new Error("Nothing to save");
        content = updateConfigText(existing ? await fsp.readFile(existing, "utf8") : "", spec);
      }
      parse(content);
    } catch (error) {
      throw httpError(400, error.message);
    }
    const file = existing || path.join(configDir, `${name}.yaml`);
    await fsp.writeFile(`${file}.tmp`, content, "utf8");
    await fsp.rename(`${file}.tmp`, file);
    res.json(await describe(name));
  }));

  router.delete("/configs/:name", route(async (req, res) => {
    const { name } = req.params;
    const file = await configFile(name);
    if (runningRun()?.config === name) throw httpError(409, "This backup is running");
    await fsp.rm(file);
    for (const key of [keyFile(name), `${keyFile(name)}.pub`]) await fsp.rm(key, { force: true });
    delete lastRuns.data[name];
    await lastRuns.save();
    res.json({ ok: true });
  }));

  // For the editor, between form and YAML: { spec, text } → the text with the form's values; { text } → its spec.
  router.post("/convert", route(async (req, res) => {
    const { spec, text = "" } = req.body || {};
    try {
      res.json(spec ? { text: updateConfigText(String(text), spec) } : { spec: parse(String(text)).spec });
    } catch (error) {
      throw httpError(400, error.message);
    }
  }));

  /** Whether a location can be reached: "" or what is wrong. */
  async function checkLocation(open, location, { isSource }) {
    try {
      const folder = await open(location);
      if (location.kind === "ssh") {
        const stat = await folder.host.call("stat", folder.root).catch(error => {
          if (error.code === 2) return null;
          throw error;
        });
        if (stat ? !stat.isDirectory() : isSource) return `${folder.root} is not a folder there`;
      } else {
        const stat = await fsp.stat(folder.root).catch(() => null);
        if (stat ? !stat.isDirectory() : isSource) return `${folder.root} is not a folder`;
      }
      return "";
    } catch (error) {
      return error.message;
    }
  }

  // Test each job's source and destination, connecting to its host.
  router.post("/configs/:name/check", route(async (req, res) => {
    let config;
    try {
      config = parse(await fsp.readFile(await configFile(req.params.name), "utf8"));
    } catch (error) {
      throw error.status ? error : httpError(400, error.message);
    }
    const { open, close } = opener({ ...config.ssh, ownKey: keyFile(req.params.name) });
    try {
      const jobs = [];
      for (const job of config.jobs) {
        jobs.push({
          name: job.name,
          source: await checkLocation(open, job.source, { isSource: true }),
          destination: await checkLocation(open, job.destination, { isSource: false })
        });
      }
      res.json({ jobs });
    } finally {
      close();
    }
  }));

  // Make the backup's SSH key, or give the one it has.
  // The comment names the key's backup and the machine it was made on, so that it's clear where a key came from.
  // MACHINE_NAME (in .env) gives the machine's name; inside Docker, the hostname is the container's.
  const keyComment = name => {
    const machine = (process.env.MACHINE_NAME || os.hostname()).replace(/[^A-Za-z0-9._-]+/g, "-");
    return `mediabot-${machine}-${name.replace(/\s+/g, "-")}`;
  };

  router.post("/configs/:name/ssh-key", route(async (req, res) => {
    const { name } = req.params;
    await configFile(name);
    if (req.body?.regenerate === true) {
      // A run may be logging in with the old key right now.
      if (runningRun()) throw httpError(409, "A backup is running: regenerate the key when it has finished");
      for (const file of [keyFile(name), `${keyFile(name)}.pub`]) await fsp.rm(file, { force: true });
    }
    if (!(await publicKey(name))) {
      try {
        await createKey(keyFile(name), keyComment(name));
      } catch (error) {
        throw error.code === "EEXIST" ? httpError(409, `${keyFile(name)} exists, but its .pub file is missing`) : error;
      }
    }
    res.json({ publicKey: await publicKey(name) });
  }));

  // The folders in a place, to pick from: { path, ssh, config } with ssh as in a config, and config the one being edited.
  router.post("/browse", route(async (req, res) => {
    let location;
    let ssh;
    try {
      location = parseLocation(String(req.body?.path || ""));
      if (location.kind === "local") placeOf(location);
      ({ ssh } = parseConfig(JSON.stringify({ ssh: req.body?.ssh, jobs: [{ source: "host:/a", destination: "host:/b" }] })));
    } catch (error) {
      throw httpError(400, error.message);
    }
    const { open, close } = opener({ ...ssh, ownKey: req.body.config ? keyFile(req.body.config) : "" });
    try {
      const folder = await open(location);
      const entries = location.kind === "ssh"
        ? (await folder.host.call("readdir", folder.root)).filter(e => e.attrs.isDirectory()).map(e => e.filename)
        : (await fsp.readdir(folder.root, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name);
      const hidden = /^(\.|lost\+found$|System Volume Information$|\$RECYCLE\.BIN$)/i;
      res.json({ folders: entries.filter(name => !hidden.test(name)).sort((a, b) => a.localeCompare(b)) });
    } catch (error) {
      throw httpError(400, `Cannot list ${req.body.path}: ${error.message}`);
    } finally {
      close();
    }
  }));

  // Host keys that a connection saw but nothing trusts yet. The user adds one from the Backup tab.
  router.get("/host-keys", (req, res) => res.json({ pending: pendingHostKeyList() }));

  router.post("/host-keys", route(async (req, res) => {
    const { id, fingerprint } = req.body || {};
    if (typeof id !== "string" || typeof fingerprint !== "string") throw httpError(400, "Say which host key to trust");
    try {
      const entry = trustHostKey(id, fingerprint);
      res.json({ ok: true, host: entry.alias });
    } catch (error) {
      throw error.status ? error : httpError(500, `Cannot add the host key: ${error.message}`);
    }
  }));

  router.get("/drives", route(async (req, res) => {
    try {
      res.json({ mountBase, drives: await drives.list() });
    } catch (error) {
      throw new Error(`Cannot list drives: ${error.message}`);
    }
  }));

  router.post("/drives/:device/mount", route(async (req, res) => {
    const { device } = req.params;
    try {
      await drives.mount(device);
    } catch (error) {
      throw error.status ? error : new Error(`Cannot mount ${device}: ${error.message}`);
    }
    res.json({ ok: true, device });
  }));

  async function mountedDrive(name) {
    if (!isSafeSegment(name)) throw httpError(400, "Invalid drive name");
    const dir = path.join(mounts.path, name);
    if (dir === media.path) throw httpError(400, "That is the media drive");
    const problem = await driveProblem(dir);
    if (problem) throw httpError(400, problem);
    return dir;
  }

  router.post("/drives/:drive/unmount", route(async (req, res) => {
    const { drive } = req.params;
    const dir = await mountedDrive(drive);
    if (runningRun()?.drives.has(drive)) throw httpError(409, "Cannot unmount while a backup is using this drive");
    try {
      await drives.unmount(dir);
    } catch (error) {
      throw new Error(`Cannot unmount ${drive}: ${error.message}`);
    }
    res.json({ ok: true, drive });
  }));

  router.get("/drives/:drive/history", route(async (req, res) => {
    const { drive } = req.params;
    const log = await readBackupLog(await mountedDrive(drive));
    const time = entry => Date.parse(entry.timestamp) || 0;
    res.json({ drive, entries: [...log.values()].sort((a, b) => time(b) - time(a)) });
  }));

  router.get("/runs", (req, res) => {
    const run = runningRun();
    const { id, config, dryRun, status, jobs, folder } = run || {};
    res.json({ running: run ? { id, config, dryRun, status, jobs, folder } : null });
  });

  // What a preview found: per job, the files that differ by folder.
  router.get("/runs/:id/differences", route((req, res) => {
    const run = runs.get(req.params.id);
    if (!run) throw httpError(404, "Run not found");
    res.json({ jobs: run.differences });
  }));

  // Run a saved config: { config, jobs?: names, dryRun?, allowEmptySource?, folder? }. `folder`: only that one of a single job.
  router.post("/runs", route(async (req, res) => {
    const { config: name, jobs: names, dryRun, allowEmptySource, folder } = req.body || {};
    let config;
    try {
      config = parse(await fsp.readFile(await configFile(name), "utf8"));
    } catch (error) {
      throw error.status ? error : httpError(400, error.message);
    }
    const all = config.jobs.length;
    if (names !== undefined) {
      if (!Array.isArray(names) || !names.length) throw httpError(400, "No jobs selected");
      const unknown = names.find(n => !config.jobs.some(job => job.name === n));
      if (unknown !== undefined) throw httpError(400, `No job named "${unknown}" in this backup`);
      config.jobs = config.jobs.filter(job => names.includes(job.name));
    }
    if (folder !== undefined && (typeof folder !== "string" || folder.includes("/") || config.jobs.length !== 1)) {
      throw httpError(400, "A folder can only be synced for one job, by its name");
    }
    // Nothing is awaited from here on, so two requests can't both get through.
    const other = runningRun();
    if (other) throw httpError(409, `"${other.config}" is running. Wait for it to finish.`);
    const run = {
      id: crypto.randomUUID(), config: name, folder, dryRun: !!dryRun, allowEmptySource: allowEmptySource === true,
      status: "running", jobs: config.jobs.map(job => job.name), partial: config.jobs.length < all, drives: drivesOf(config.jobs),
      lines: [], state: {}, results: [], differences: [], clients: new Set(), abort: new AbortController()
    };
    runs.set(run.id, run);
    res.json({ id: run.id });
    execute(run, config).catch(error => console.error(`[backup] ${error.stack}`));
  }));

  router.post("/runs/:id/cancel", (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) return res.status(404).json({ error: "Run not found" });
    if (run.status === "running") run.abort.abort();
    res.json({ id: run.id, status: run.status });
  });

  // A run's events: first what already happened, then live.
  router.get("/runs/:id/stream", (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) return res.status(404).end();
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.flushHeaders();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    for (const event of ["scan", "preflight", "progress"]) if (run.state[event]) send(event, run.state[event]);
    for (const line of run.lines) send("line", line);
    if (run.status !== "running") {
      send("done", { status: run.status });
      return res.end();
    }
    run.clients.add(res);
    req.on("close", () => run.clients.delete(res));
  });

  return router;
}
