import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { JsonStore } from "./lib/store.js";
import { SCAN_DETAIL, STATUS, autoChoice, decisionKey, isUnder } from "./lib/decisions.js";
import { ACTIONS, CONFLICTS, applyItem, planToScript } from "./lib/plan.js";
import { TmdbClient, TmdbError } from "./lib/tmdb.js";
import { detectMovie, detectShow, enrichCandidates, guessTerms, matchScore } from "./lib/detect.js";
import { fileInfo, probeFile, qualityLabel } from "./lib/mediainfo.js";
import { formatPath, parseFormat, validateFormat } from "./lib/format.js";
import { baseName, languageCode } from "./lib/release-info.js";
import { isVideo, listVideoFiles } from "./lib/files.js";
import {
  KIDS_RATINGS, KIDS_TV_RATINGS, MOVIE_RATINGS, TV_RATINGS, isKidsMovie, isKidsShow,
  isManualKids, kidFriendlyValue, kidsOf, parseKidFriendly
} from "./lib/kids.js";
import { conflictingTitle, episodeCode, guessShowFolder, parseEpisode, seasonOfFolderName, showNamesForFiles } from "./lib/tv.js";
import { checkInfoYaml, tidyInfoYaml } from "./lib/info-check.js";
import { folderSize, infoYamlChanges, readInfoYaml, reviewFolder, reviewLibrary, updateInfoYaml } from "./lib/review.js";
import { infoDate } from "./lib/info-yaml.js";
import { lowestQuality, updateShowQuality } from "./lib/show-quality.js";
import { REVIEW_STATUSES, matchingFor, reviewStatus } from "./lib/matching.js";
import { findSubtitles, matchPercent, ownsFolder, planInfo } from "./lib/sidecars.js";
import { safeName, sanitizeTree } from "./lib/safe-names.js";
import { applyFix, folderClash, libraryRelative, mergeFolders, mergeInto, mergeLeftovers, moveFolder, splitVideos } from "./lib/relocate.js";
import { createBackupRouter } from "./lib/backup/routes.js";
import { LABEL_PATTERN } from "./lib/backup/filter.js";
import { subtitleFetch } from "./lib/daemon/jobs/subtitle-fetch.js";
import { canFetch, subtitleScan } from "./lib/daemon/jobs/subtitle-scan.js";
import { subtitleSync } from "./lib/daemon/jobs/subtitle-sync.js";
import { Reanalysis } from "./lib/daemon/reanalysis.js";
import { Limits } from "./lib/daemon/limits.js";
import { BusyError, PathLocks } from "./lib/daemon/locks.js";
import { JobQueue } from "./lib/daemon/queue.js";
import { createDaemonRouter } from "./lib/daemon/routes.js";
import { Daemon } from "./lib/daemon/runner.js";
import { externalSubtitleLanguages, refreshSubtitleLanguages } from "./lib/subtitles/languages.js";
import { OpenSubtitles, PROVIDER } from "./lib/subtitles/opensubtitles.js";
import { recordEnglish } from "./lib/subtitles/record.js";
import { SUBTITLE_PRIORITIES } from "./lib/subtitles/priority.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const CONFIG_DIR = path.join(__dirname, "configs");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
// TheMovieDB for movies; TheMovieDB::TV for TV episodes (FileBot's name for it).
const DATABASES = ["TheMovieDB", "TheMovieDB::TV"];
const isTv = db => db === "TheMovieDB::TV";
const kindOf = db => (isTv(db) ? "tv" : "movie");
const SCAN_THREADS = 6; // files looked up at once
const CANDIDATE_LIMIT = 12;

await fs.mkdir(CONFIG_DIR, { recursive: true });
await fs.mkdir(DATA_DIR, { recursive: true });

// Lookup table of every file's match, saved after each file so an interrupted
// preview resumes at the next undecided file.
const decisions = await new JsonStore(path.join(DATA_DIR, "decisions.json"), { entries: {} }).load();
// The latest preview's list of changes; Execute and Export only ever use this.
const planStore = await new JsonStore(path.join(DATA_DIR, "plan.json"), null).load();
// Review settings: the four library folders and their naming conventions.
const REVIEW_DEFAULTS = {
  moviesDir: "",
  kidsMoviesDir: "",
  movieFormat: "{plex}",
  tvDir: "",
  kidsTvDir: "",
  tvFormat: "{plex}",
  // The US ratings that count as kids titles (a title is kids when all its ratings are in the list).
  kidsMovieRatings: KIDS_RATINGS,
  kidsTvRatings: KIDS_TV_RATINGS
};
const reviewSettings = await new JsonStore(path.join(DATA_DIR, "review-config.json"), REVIEW_DEFAULTS).load();

const tmdb = new TmdbClient({ cacheDir: path.join(DATA_DIR, "tmdb-cache") });

let activeJob = null;

// Held by whatever is changing files, so the daemon and the pages don't get in each other's way.
const locks = new PathLocks();

/**
 * A request handler that changes files: waits for its turn first. It may touch any of the
 * libraries, so it has everything to itself. Dry runs change nothing and go ahead.
 */
function changesFiles(label, handler, { long = false } = {}) {
  return async (req, res) => {
    if (req.body?.dryRun) return handler(req, res);
    let release;
    try {
      release = await locks.acquire(["/"], label, { long });
    } catch (error) {
      return res.status(error instanceof BusyError ? 409 : 500).json({ error: error.message });
    }
    try {
      // Nobody is there any more to see what a change made now would do.
      if (!res.destroyed) await handler(req, res);
    } finally {
      release();
    }
  };
}

const DEV = process.argv.includes("--dev");
const PUBLIC_DIR = path.join(__dirname, "public");

app.use(express.json({ limit: "100kb" }));

if (DEV) {
  // Live reload: the API restarts via `node --watch`; the browser reloads when
  // files in public/ change, or when it reconnects to a freshly restarted server.
  const { watch } = await import("node:fs");
  const bootId = String(Date.now());
  const clients = new Set();
  let debounce;

  watch(PUBLIC_DIR, { recursive: true }, () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      for (const client of clients) client.write("event: reload\ndata: {}\n\n");
    }, 100);
  });

  app.get("/__livereload", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    });
    res.write(`event: hello\ndata: ${bootId}\n\n`);
    clients.add(res);
    res.on("close", () => clients.delete(res));
  });

  const reloadScript = `<script>
(() => {
  let boot;
  const es = new EventSource("/__livereload");
  es.addEventListener("hello", e => {
    if (boot && boot !== e.data) location.reload();
    boot = e.data;
  });
  es.addEventListener("reload", () => location.reload());
})();
</script>`;

  app.get(["/", "/index.html"], async (req, res, next) => {
    try {
      const html = await fs.readFile(path.join(PUBLIC_DIR, "index.html"), "utf8");
      res.type("html").send(html.replace("</body>", `${reloadScript}\n</body>`));
    } catch (error) {
      next(error);
    }
  });
}

app.use(express.static(PUBLIC_DIR));

// Backup tab: runs the backups in configs/backups, between the media drive, USB drives and other computers.
const BACKUP_SOURCE_BASE = process.env.BACKUP_SOURCE_BASE || "/mnt/MEDIA";
const BACKUP_MOUNT_BASE = process.env.BACKUP_MOUNT_BASE || "/mnt/usb";
// This server's name in the filter of each title's info.yaml (filter: { LABEL: false } keeps the title off this server).
const SERVER_LABEL = process.env.SERVER_LABEL?.trim() || null;
if (SERVER_LABEL && !LABEL_PATTERN.test(SERVER_LABEL)) {
  throw new Error(`SERVER_LABEL "${SERVER_LABEL}" may only have letters, digits and underscores`);
}
app.use("/api/backup", await createBackupRouter({
  sourceBase: BACKUP_SOURCE_BASE,
  mountBase: BACKUP_MOUNT_BASE,
  serverLabel: SERVER_LABEL,
  configDir: path.join(CONFIG_DIR, "backups"),
  dataDir: DATA_DIR,
  lockFolders: (folders, signal) => locks.acquire(folders, "A copy to the media drive", { long: true, patient: true, signal }),
  onMediaChanged: async files => {
    for (const folder of showFoldersOf(files)) await rescanShow(folder);
  }
}));

function cleanName(name) {
  return String(name || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 100);
}

const LEGACY_CONFLICTS = { override: "replace", rename: "auto", index: "auto" };

function validateConfig(config) {
  if (!config || typeof config !== "object") {
    throw new Error("Configuration must be an object");
  }

  if (!config.input || typeof config.input !== "string") {
    throw new Error("An input path is required");
  }

  if (!config.format || typeof config.format !== "string") {
    throw new Error("A format expression is required");
  }

  const database = config.database || "TheMovieDB";
  if (!DATABASES.includes(database)) {
    throw new Error(`Unsupported database: ${database}. Use one of: ${DATABASES.join(", ")}.`);
  }
  validateFormat(config.format, { tv: isTv(database) });

  const action = config.action || "move";
  if (!ACTIONS.includes(action)) {
    throw new Error(`Unsupported action: ${action}`);
  }

  let conflict = config.conflict || "auto";
  conflict = LEGACY_CONFLICTS[conflict] || conflict;
  if (!CONFLICTS.includes(conflict)) {
    throw new Error(`Unsupported conflict mode: ${conflict}`);
  }

  const kidsOutput = typeof config.kidsOutput === "string" ? config.kidsOutput.trim() : "";
  if (kidsOutput && !path.isAbsolute(kidsOutput)) {
    throw new Error("The kids path must be a full path (starting with /)");
  }
  if (kidsOutput && config.format.startsWith("/")) {
    throw new Error("The kids path can't be used with a format that starts with /");
  }

  return {
    input: config.input,
    output: config.output || "",
    kidsOutput,
    format: config.format,
    database,
    language: config.language || "English",
    action,
    recursive: config.recursive !== false,
    nonStrict: config.nonStrict !== false,
    conflict
  };
}

async function listConfigs() {
  const files = await fs.readdir(CONFIG_DIR);
  return files
    .filter(file => file.endsWith(".json"))
    .map(file => file.slice(0, -5))
    .sort();
}

/* ---------- Saved configurations ---------- */

app.get("/api/configs", async (req, res) => {
  try {
    res.json(await listConfigs());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/configs/:name", async (req, res) => {
  try {
    const file = path.join(CONFIG_DIR, `${cleanName(req.params.name)}.json`);
    const config = JSON.parse(await fs.readFile(file, "utf8"));
    res.json(config);
  } catch {
    res.status(404).json({ error: "Configuration not found" });
  }
});

app.put("/api/configs/:name", async (req, res) => {
  try {
    const name = cleanName(req.params.name);

    if (!name) {
      return res.status(400).json({ error: "Invalid configuration name" });
    }

    const config = validateConfig(req.body);

    await fs.writeFile(
      path.join(CONFIG_DIR, `${name}.json`),
      JSON.stringify(config, null, 2)
    );

    res.json({ name, config });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete("/api/configs/:name", async (req, res) => {
  try {
    const file = path.join(CONFIG_DIR, `${cleanName(req.params.name)}.json`);
    await fs.unlink(file);
    res.json({ ok: true });
  } catch {
    res.status(404).json({ error: "Configuration not found" });
  }
});

/* ---------- Helpers ---------- */

/** Absolute and symlink-resolved forms of the input folder. */
async function inputRoots(input) {
  const resolved = path.resolve(input);
  const real = await fs.realpath(resolved).catch(() => resolved);
  return [...new Set([resolved, real])];
}

function entriesFor(db, roots) {
  return Object.values(decisions.data.entries).filter(
    entry => entry.db === db && isUnder(entry.path, roots)
  );
}

function summarize(entries) {
  const counts = { auto: 0, answered: 0, pending: 0, skipped: 0 };
  for (const entry of entries) counts[entry.status] = (counts[entry.status] || 0) + 1;
  return counts;
}

/** Open a server-sent-event stream; aborts `controller` if the client goes away. */
function openStream(res, controller) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });

  let ended = false;
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);

  res.on("close", () => {
    clearInterval(heartbeat);
    if (!ended) controller.abort();
    ended = true;
  });

  return {
    send(event, data) {
      if (ended) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      clearInterval(heartbeat);
      if (!ended) {
        ended = true;
        res.end();
      }
    }
  };
}

/* ---------- Preview: scan, questions, plan ---------- */

/** What a decision remembers about the movie or show it chose: enough to show it without a lookup. */
function choiceOf(m) {
  return {
    id: Number(m.id),
    name: m.name ?? null,
    year: m.year ?? null,
    runtime: m.runtime || null,
    studios: m.studios?.length ? m.studios : m.network ? [m.network] : [],
    directors: m.directors || [],
    collection: m.collection || null
  };
}

/** Shape a TheMovieDB movie for the lookup table (what the question UI shows). */
function describeCandidate(m) {
  return {
    id: m.id,
    name: m.name,
    year: m.year,
    released: m.released || null,
    runtime: m.runtime || null,
    studios: m.studios?.length ? m.studios : undefined,
    directors: m.directors?.length ? m.directors : undefined,
    collection: m.collection || undefined,
    popularity: m.popularity || 0,
    imdb: m.imdb || null,
    language: m.language || null,
    aliases: (m.aliases || []).slice(0, 4),
    seasons: m.seasons ?? undefined,
    network: m.network ?? undefined,
    score: m.score ?? null
  };
}

/** Files of the same show share a key, so one answer covers every episode. */
function showKeyFor(filePath, roots) {
  return guessTerms(filePath, { roots, kind: "tv" }).queries[0] || null;
}

/**
 * The show already settled for other episodes of this group: one the user
 * picked, or else the one every earlier episode in the show folder was matched to.
 */
function rememberedShow(db, showKey, folder) {
  if (!showKey) return null;
  const inGroup = entry => entry.showKey === showKey || (folder && isUnder(entry.path, [folder]));
  const matched = Object.values(decisions.data.entries).filter(
    entry => entry.db === db && entry.choice && inGroup(entry) &&
      (entry.status === STATUS.ANSWERED || entry.status === STATUS.AUTO)
  );
  const answered = matched.find(entry => entry.status === STATUS.ANSWERED);
  if (answered) return answered.choice;
  const ids = new Set(matched.map(entry => entry.choice.id));
  return ids.size === 1 ? matched[0].choice : null;
}

/** Run `task` for every item, `threads` at a time. */
async function eachLimited(items, threads, signal, task) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(threads, items.length) }, worker));
}

/** Look up a TheMovieDB entry and its details; lookup errors become a message. */
async function lookUp(filePath, { language, roots, signal, kind, names }) {
  const detect = kind === "tv" ? detectShow : detectMovie;
  try {
    const found = await detect(filePath, { tmdb, language, roots, signal, names });
    const candidates = await enrichCandidates(found.candidates.slice(0, CANDIDATE_LIMIT), { tmdb, language, signal, kind });
    return { ...found, candidates: candidates.map(describeCandidate) };
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof TmdbError && /API key/.test(error.message)) throw error;
    return { guess: null, queries: [], candidates: [], error: error.message };
  }
}

/** Look up every new video file under the input folder on TheMovieDB. */
async function scanForQuestions(config, roots, { stream, signal }) {
  const db = config.database;
  const language = languageCode(config.language);
  // Skip files already decided. Unanswered questions (and TV files without an
  // episode number) from an older scan are looked up again with the newer rules.
  const known = new Set(
    Object.values(decisions.data.entries)
      .filter(entry => entry.db === db)
      .filter(entry => (entry.status !== STATUS.PENDING && entry.reason !== "noepisode") || (entry.detail || 1) >= SCAN_DETAIL)
      .map(entry => entry.path)
  );

  const tv = isTv(db);
  const what = tv ? "TV episodes" : "video files";
  stream.send("stage", { name: "scan", command: `Looking up ${what} in ${config.input} on TheMovieDB (${language})` });

  const all = await listVideoFiles(config.input, { recursive: config.recursive, signal });
  const files = all.filter(file => !known.has(file));
  const progress = { scanned: 0, total: files.length };
  stream.send("progress", { ...progress, skipped: all.length - files.length });

  // Results are saved every couple of seconds (and at the end, even when cancelled),
  // not after every file: the lookup table can be many megabytes.
  try {
    const options = { config, roots, language, db, stream, signal, progress };
    await (tv ? scanShows(files, options) : scanMovies(files, options));
  } finally {
    await decisions.flush();
  }
}

/** Movies: each file is looked up on its own. */
async function scanMovies(files, { config, roots, language, db, stream, signal, progress }) {
  await eachLimited(files, SCAN_THREADS, signal, async filePath => {
    const key = decisionKey(db, filePath);
    const previous = decisions.data.entries[key];
    const [file, result] = await Promise.all([
      fileInfo(filePath),
      lookUp(filePath, { language, roots, signal, kind: "movie" })
    ]);
    if (signal.aborted) return;

    const { candidates } = result;
    // A file the user asked to change stays a question even if it could be auto-matched.
    const auto = previous?.ask ? null : autoChoice(filePath, candidates, file, { strict: !config.nonStrict });
    const choice = auto?.choice ? choiceOf(auto.choice) : null;
    const entry = {
      path: filePath,
      db,
      status: choice ? STATUS.AUTO : STATUS.PENDING,
      choice,
      reason: auto?.reason,
      ask: previous?.ask || undefined,
      file,
      guess: result.guess,
      queries: result.queries,
      candidates,
      detail: SCAN_DETAIL,
      error: result.error || undefined,
      updatedAt: new Date().toISOString()
    };
    decisions.data.entries[key] = entry;
    decisions.saveSoon();

    progress.scanned += 1;
    const label = choice ? `${choice.name} (${choice.year ?? "?"})` : candidates.length ? "needs an answer" : "no match";
    stream.send("log", { text: `${path.basename(filePath)}  [${result.queries.join(" | ") || "no query"}]  →  ${label}\n` });
    stream.send("batch", { entries: [entry] });
    stream.send("progress", progress);
  });
}

/**
 * Season and episode numbers for files in one folder. Files with only an
 * episode number ("Ep 03.mkv") take the season most of their neighbours are in.
 */
function parseFolderEpisodes(files) {
  const parsed = new Map(files.map(file => [file, parseEpisode(file)]));
  const seasons = new Map();
  for (const episode of parsed.values()) {
    if (episode) seasons.set(episode.season, (seasons.get(episode.season) || 0) + 1);
  }
  const [season, count] = [...seasons.entries()].sort((a, b) => b[1] - a[1])[0] || [];
  const found = [...seasons.values()].reduce((a, b) => a + b, 0);
  if (season !== undefined && count >= found * 0.75) {
    for (const [file, episode] of parsed) {
      if (!episode) parsed.set(file, parseEpisode(file, { season }));
    }
  }
  return parsed;
}

/**
 * TV: every video file in a show's folder is taken to be an episode of that
 * one show, so each show is looked up once and asked about once.
 */
async function scanShows(files, { config, roots, language, db, stream, signal, progress }) {
  // Group by show folder; files directly in a library folder are grouped by name.
  const groups = new Map();
  for (const file of files) {
    const folder = guessShowFolder(file, roots);
    const key = folder || `name:${showKeyFor(file, roots) || file}`;
    if (!groups.has(key)) groups.set(key, { key, folder, files: [] });
    groups.get(key).files.push(file);
  }

  // Season fallback works per folder (a show folder can hold several seasons).
  const byFolder = new Map();
  for (const file of files) {
    const dir = path.dirname(file);
    if (!byFolder.has(dir)) byFolder.set(dir, []);
    byFolder.get(dir).push(file);
  }
  const episodes = new Map();
  for (const list of byFolder.values()) {
    for (const [file, episode] of parseFolderEpisodes(list)) episodes.set(file, episode);
  }

  await eachLimited([...groups.values()], SCAN_THREADS, signal, async group => {
    const now = new Date().toISOString();
    const showKey = group.key;
    const base = file => ({ path: file, db, showKey, detail: SCAN_DETAIL, file: {}, updatedAt: now });
    const previousOf = file => decisions.data.entries[decisionKey(db, file)];
    const label = group.folder ? path.relative(config.input, group.folder) || path.basename(group.folder) : path.basename(group.files[0]);

    const withEpisode = group.files.filter(file => episodes.get(file));
    const entries = group.files
      .filter(file => !episodes.get(file))
      // Nothing says which episode this is (extras, date-based names, …): leave it out.
      .map(file => ({ ...base(file), status: STATUS.SKIPPED, choice: null, reason: "noepisode", candidates: [] }));

    let summary = "";
    if (withEpisode.length) {
      const asked = withEpisode.filter(file => previousOf(file)?.ask);
      const remembered = asked.length ? null : rememberedShow(db, showKey, group.folder);
      let result = { queries: [], candidates: [] };
      let choice = remembered;
      let reason = remembered ? "show" : undefined;

      if (!remembered) {
        const names = showNamesForFiles(withEpisode, roots);
        result = await lookUp(withEpisode[0], { language, roots, signal, kind: "tv", names });
        if (signal.aborted) return;
        // An episode's running time says nothing about which show it is.
        const auto = autoChoice(withEpisode[0], result.candidates, {}, { strict: !config.nonStrict });
        choice = auto?.choice ? choiceOf(auto.choice) : null;
        reason = auto?.reason;
      }

      const episodeEntries = withEpisode.map(file => {
        const { season, episodes: numbers } = episodes.get(file);
        const pending = !choice || previousOf(file)?.ask;
        return {
          ...base(file),
          episode: { season, episodes: numbers },
          status: pending ? STATUS.PENDING : STATUS.AUTO,
          choice: pending ? null : choice,
          reason: pending ? undefined : reason,
          ask: previousOf(file)?.ask || undefined,
          candidates: []
        };
      });
      // The show's candidates are kept once, on its first unanswered episode (or its first episode).
      const lead = episodeEntries.find(entry => entry.status === STATUS.PENDING) || episodeEntries[0];
      Object.assign(lead, { guess: result.guess, queries: result.queries, candidates: result.candidates, error: result.error || undefined });
      entries.push(...episodeEntries);

      summary = choice
        ? `${choice.name} (${choice.year ?? "?"})${remembered ? ", as before" : ""}`
        : result.candidates.length ? "needs an answer" : "no match";
      if (asked.length) summary += ` (${asked.length} to answer again)`;
      summary = `${withEpisode.length} episode(s) [${result.queries.join(" | ") || "no query"}] → ${summary}`;
    }
    const skipped = group.files.length - withEpisode.length;
    if (skipped) summary += `${summary ? "; " : ""}${skipped} skipped (no season/episode number)`;

    for (const entry of entries) decisions.data.entries[decisionKey(db, entry.path)] = entry;
    decisions.saveSoon();

    progress.scanned += group.files.length;
    stream.send("log", { text: `${label}: ${summary}\n` });
    stream.send("batch", { entries });
    stream.send("progress", progress);
  });
}

/** Movie or show details for the format (IMDb id, genres, …); falls back to the stored choice. */
async function movieForPlan(choice, language, signal, tv = false) {
  try {
    return { ...(await (tv ? tmdb.tvShow(choice.id, { language, signal }) : tmdb.movie(choice.id, { language, signal }))) };
  } catch (error) {
    if (signal.aborted) throw error;
    if (!choice.name) throw new Error(`Could not load TheMovieDB #${choice.id}: ${error.message}`);
    return { id: choice.id, name: choice.name, year: choice.year };
  }
}

const MEDIA_BINDINGS = /\b(vf|hd|vc|ac|channels)\b/;

/**
 * The episode's titles and air date from TheMovieDB, or a reason it can't be named.
 * Returns { episode } or { skip: "reason" }.
 */
async function episodeForPlan(show, entry, language, signal, cache) {
  // The season found at scan time covers files that only have an episode number.
  const parsed = parseEpisode(entry.path, { season: entry.episode?.season ?? entry.forceSeason ?? null });
  if (!parsed) return { skip: "no season/episode number in the name" };
  // A season picked by hand wins over the one in the name (Review: "Season" override).
  if (entry.forceSeason != null) parsed.season = entry.forceSeason;
  let list;
  try {
    const key = `${show.id}/${parsed.season}`;
    if (!cache.has(key)) cache.set(key, tmdb.tvSeason(show.id, parsed.season, { language, signal }));
    list = await cache.get(key);
  } catch (error) {
    if (signal.aborted) throw error;
    return { skip: `could not load season ${parsed.season} of ${show.name}: ${error.message}` };
  }
  const found = parsed.episodes.map(n => list.find(e => e.episode === n));
  if (found.some(e => !e)) {
    // Often DVD vs. broadcast order, or a show that was matched wrongly.
    return { skip: `${show.name} (${show.year ?? "?"}) has no ${episodeCode(parsed)} on TheMovieDB` };
  }
  const other = conflictingTitle(parsed, list, { showName: show.name });
  if (other) {
    return {
      skip:
        `the name says "${other.said}", which is ${episodeCode({ season: parsed.season, episodes: [other.episode] })} ` +
        `"${other.name}" on TheMovieDB, but ${episodeCode(parsed)} there is "${found[0].name}". ` +
        `It may be numbered in DVD order; TheMovieDB uses broadcast order`
    };
  }
  return {
    episode: {
      season: parsed.season,
      episodes: parsed.episodes,
      titles: found.map(e => e.name),
      airdate: found[0].airdate
    }
  };
}

/** Work out every matched file's new path. */
async function buildPlan(config, roots, { stream, signal }) {
  const db = config.database;
  const tv = isTv(db);
  const language = languageCode(config.language);
  const entries = entriesFor(db, roots)
    .filter(entry => entry.choice && (entry.status === STATUS.AUTO || entry.status === STATUS.ANSWERED))
    .sort((a, b) => a.path.localeCompare(b.path));

  stream.send("stage", { name: "plan", command: `Formatting ${entries.length} file(s) with ${config.format}` });

  const needsMedia = MEDIA_BINDINGS.test(config.format);
  const details = new Map(); // TheMovieDB id -> promise of movie/show details
  const seasons = new Map(); // "showId/season" -> promise of the season's episodes

  // Fetch every show/movie and season up front, several at a time (TmdbClient
  // limits how many run at once), rather than one by one as the loop reaches them.
  const quiet = promise => promise.catch(() => {}); // errors surface where each one is awaited
  for (const entry of entries) {
    const id = entry.choice.id;
    if (!details.has(id)) quiet(details.set(id, movieForPlan(entry.choice, language, signal, tv)).get(id));
    const season = entry.episode?.season;
    const key = `${id}/${season}`;
    if (tv && season != null && !seasons.has(key)) quiet(seasons.set(key, tmdb.tvSeason(id, season, { language, signal })).get(key));
  }
  const items = [];
  const targets = new Map();
  const total = entries.length;
  let planned = 0;
  stream.send("planProgress", { planned, total });

  for (const entry of entries) {
    if (signal.aborted) return null;
    if (planned > 0) stream.send("planProgress", { planned, total });
    planned += 1;
    try {
      await fs.access(entry.path);
    } catch {
      stream.send("log", { text: `Skipped (file no longer exists): ${entry.path}\n` });
      continue;
    }

    // Many files share a show (and a season): load each one once per plan.
    if (!details.has(entry.choice.id)) details.set(entry.choice.id, movieForPlan(entry.choice, language, signal, tv));
    const movie = await details.get(entry.choice.id);
    if (config.kidsOutput && !movie.certifications) {
      // Details unavailable, so the rating is unknown: don't guess which folder it belongs in.
      stream.send("log", { text: `Skipped (could not look up its rating): ${entry.path}\n` });
      continue;
    }

    let episode = null;
    if (tv) {
      const result = await episodeForPlan(movie, entry, language, signal, seasons);
      if (result.skip) {
        stream.send("log", { text: `Skipped (${result.skip}): ${entry.path}\n` });
        continue;
      }
      episode = result.episode;
    }

    const { kidsMovieRatings, kidsTvRatings } = getReviewSettings();
    const kids = Boolean(config.kidsOutput) && (tv ? isKidsShow(movie, kidsTvRatings) : isKidsMovie(movie, kidsMovieRatings));
    const output = kids ? config.kidsOutput : config.output;

    let file = entry.file || {};
    if (needsMedia && !file.vcodec) {
      file = { ...file, ...(await fileInfo(entry.path)) };
      entry.file = file;
    }

    let to;
    try {
      to = formatPath(config.format, entry.path, movie, file, output, episode);
    } catch (error) {
      stream.send("log", { text: `Skipped: ${error.message}\n` });
      continue;
    }

    if (to === entry.path) {
      stream.send("log", { text: `Already named: ${entry.path}\n` });
      continue;
    }
    if (targets.has(to)) {
      stream.send("log", { text: `Skipped (same destination as ${targets.get(to)}): ${entry.path}\n` });
      continue;
    }
    targets.set(to, entry.path);

    const match = choiceOf(movie);
    if (episode) {
      match.episode = episodeCode(episode);
      match.title = episode.titles.filter(Boolean).join(" & ") || null;
    }
    // Subtitles and info.yaml go along with the video.
    const owned = await ownsFolder(entry.path, roots);
    const subtitles = (await findSubtitles(entry.path, to, { owned })).filter(s => s.from !== s.to);
    const root = roots.find(r => isUnder(entry.path, [r])) || config.input;
    const info = tv
      ? null
      : await planInfo({
          movie,
          from: entry.path,
          to,
          root,
          owned,
          manual: entry.status === STATUS.ANSWERED,
          kidFriendly: movie.certifications ? isKidsMovie(movie, kidsMovieRatings) : null,
          // The "match NN%" the question showed for this film; worked out again for older entries.
          percent: matchPercent(
            entry.candidates?.find(c => c.id === movie.id)?.score ?? matchScore(entry.path, movie, { roots, kind: "movie" })
          )
        });

    const item = { from: entry.path, to, match, kids };
    if (subtitles.length) item.subtitles = subtitles;
    if (info) item.info = info;
    items.push(item);
    const extras = [
      ...subtitles.map(s => `    + ${s.to}\n`),
      ...(info ? [`    + ${info.to}${info.created ? " (new)" : ""}\n`] : [])
    ].join("");
    stream.send("log", { text: `[PLAN${kids ? " KIDS" : ""}] ${entry.path}\n    → ${to}\n${extras}` });
  }

  // An info.yaml belongs to one movie: leave it out where several videos share a destination folder.
  const perFolder = new Map();
  for (const item of items) {
    if (item.info) perFolder.set(item.info.to, (perFolder.get(item.info.to) || 0) + 1);
  }
  for (const item of items) {
    if (item.info && perFolder.get(item.info.to) > 1) delete item.info;
  }

  stream.send("planProgress", { planned: total, total });
  await decisions.save();
  return items;
}

function claimJob(res, kind) {
  if (activeJob) {
    res.status(409).json({ error: `A ${activeJob.kind} is already running. Cancel it or wait for it to finish.` });
    return null;
  }
  const controller = new AbortController();
  activeJob = { kind, controller };
  return controller;
}

app.post("/api/preview", async (req, res) => {
  let config;
  try {
    config = validateConfig(req.body);
    const stat = await fs.stat(config.input);
    if (!stat.isDirectory() && !stat.isFile()) throw new Error("Input path not found");
  } catch (error) {
    const message = error.code === "ENOENT" ? `Input path not found: ${config.input}` : error.message;
    return res.status(400).json({ error: message });
  }

  if (!tmdb.configured) {
    return res.status(400).json({
      error: "No TheMovieDB API key. Set TMDB_API_KEY (v3 API key or v4 read access token) and restart the server."
    });
  }

  const controller = claimJob(res, "preview");
  if (!controller) return;

  const { signal } = controller;
  const stream = openStream(res, controller);

  try {
    // A new preview replaces the old plan, so Execute can never run a stale one.
    planStore.data = null;
    await planStore.clear();

    const db = config.database;
    const roots = await inputRoots(config.input);

    // Show questions left over from earlier runs right away.
    const leftover = entriesFor(db, roots).filter(entry => entry.status === STATUS.PENDING);
    if (leftover.length) stream.send("batch", { entries: leftover });

    await scanForQuestions(config, roots, { stream, signal });
    if (signal.aborted) return;

    const counts = summarize(entriesFor(db, roots));
    stream.send("counts", counts);

    if (counts.pending) {
      stream.send("done", { status: "needs-answers", pending: counts.pending });
      return;
    }

    const items = await buildPlan(config, roots, { stream, signal });
    if (!items || signal.aborted) return;

    planStore.data = {
      createdAt: new Date().toISOString(),
      config,
      items,
      executedAt: null
    };
    await planStore.save();

    stream.send("plan", planStore.data);
    stream.send("done", { status: "planned", count: items.length });
  } catch (error) {
    if (!signal.aborted) stream.send("error", { message: error.message });
  } finally {
    activeJob = null;
    stream.end();
  }
});

/* ---------- Questions / lookup table ---------- */

app.get("/api/decisions", async (req, res) => {
  try {
    const db = String(req.query.db || "TheMovieDB");
    const input = String(req.query.input || "");
    const entries = input ? entriesFor(db, await inputRoots(input)) : [];
    entries.sort((a, b) => a.path.localeCompare(b.path));

    res.json({ counts: summarize(entries), entries });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put("/api/decisions", async (req, res) => {
  const { db = "TheMovieDB", path: filePath, choice, id, skip, wholeShow } = req.body || {};
  const key = decisionKey(db, filePath);
  const entry = decisions.data.entries[key];

  if (!entry) {
    return res.status(404).json({ error: "Unknown file" });
  }

  if (req.body.ask) {
    // Turn a decided file back into a question.
    entry.status = STATUS.PENDING;
    entry.choice = null;
    entry.reason = undefined;
    entry.ask = true;
    if (!entry.candidates?.length) {
      // TV episodes share their show's candidates, kept on one episode of it.
      const sibling = entry.showKey && Object.values(decisions.data.entries).find(
        other => other.db === entry.db && other.showKey === entry.showKey && other.candidates?.length
      );
      if (sibling) {
        Object.assign(entry, { candidates: sibling.candidates, queries: sibling.queries, guess: sibling.guess });
      } else {
        // Older entries kept no candidate list: look the file up again on the next preview.
        entry.detail = 0;
      }
    }
  } else if (skip) {
    entry.status = STATUS.SKIPPED;
    entry.choice = null;
    entry.ask = undefined;
  } else if (choice?.id || id) {
    const picked = choice?.id
      ? choice
      : entry.candidates?.find(c => String(c.id) === String(id)) || { id: Number(id), name: null, year: null };

    if (!Number.isInteger(Number(picked.id)) || Number(picked.id) <= 0) {
      return res.status(400).json({ error: "Invalid TheMovieDB id" });
    }

    // Look the full details up (cached) so the decision can show runtime, studio and series.
    let details = picked;
    if (tmdb.configured && (!picked.name || !picked.runtime)) {
      try {
        const options = { language: languageCode(req.body.language) };
        details = { ...picked, ...(await (isTv(db) ? tmdb.tvShow(Number(picked.id), options) : tmdb.movie(Number(picked.id), options))) };
      } catch (error) {
        if (!picked.name) return res.status(400).json({ error: `TheMovieDB #${picked.id}: ${error.message}` });
      }
    }

    entry.status = STATUS.ANSWERED;
    entry.ask = undefined;
    entry.choice = choiceOf({ ...details, id: picked.id });
  } else {
    return res.status(400).json({ error: "Provide choice, id, skip or ask" });
  }

  entry.updatedAt = new Date().toISOString();

  // A show picked for one episode is the show for its other unanswered episodes
  // (and "skip this show" skips them all).
  const others = [];
  const spread = entry.status === STATUS.ANSWERED || (entry.status === STATUS.SKIPPED && wholeShow);
  if (isTv(db) && entry.showKey && spread) {
    for (const other of Object.values(decisions.data.entries)) {
      if (other === entry || other.db !== db || other.showKey !== entry.showKey || other.status !== STATUS.PENDING) continue;
      other.status = entry.status;
      other.choice = entry.choice;
      other.ask = undefined;
      other.updatedAt = entry.updatedAt;
      others.push(other);
    }
  }

  await decisions.save();
  res.json({ ...entry, others });
});

/** Search TheMovieDB by hand: ?q=title (a trailing year filters), &path= ranks against that file's guesses. */
app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Enter a title to search for" });
  if (!tmdb.configured) return res.status(400).json({ error: "No TheMovieDB API key (TMDB_API_KEY)." });

  try {
    const language = languageCode(req.query.language);
    const match = q.match(/^(.+?)\s*[(]?((?:19|20)\d{2})[)]?$/);
    const title = match ? match[1] : q;
    const year = match ? Number(match[2]) : undefined;
    const kind = kindOf(String(req.query.db || ""));
    const search = (text, options) => (kind === "tv" ? tmdb.searchTv(text, options) : tmdb.searchMovie(text, options));
    let results = await search(title, { year, language });
    if (!results.length && year) results = await search(q, { language });
    const enriched = await enrichCandidates(results.slice(0, CANDIDATE_LIMIT), { tmdb, language, kind });
    res.json({ candidates: enriched.map(describeCandidate) });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

/** What the detector would search for a path (for debugging guesses). */
app.get("/api/guess", (req, res) => {
  const filePath = String(req.query.path || "");
  if (!filePath) return res.status(400).json({ error: "path is required" });
  const kind = kindOf(String(req.query.db || ""));
  res.json({ ...guessTerms(filePath, { kind }), episode: kind === "tv" ? parseEpisode(filePath) : undefined });
});

/** Forget a file's answer so it is asked again (it is rescanned on the next preview). */
app.delete("/api/decisions", async (req, res) => {
  const { db = "TheMovieDB", path: filePath } = req.body || {};
  delete decisions.data.entries[decisionKey(db, filePath)];
  await decisions.save();
  res.json({ ok: true });
});

/* ---------- Media playback ---------- */

// Browsers sniff the container; Matroska is served as WebM, which Chrome and
// Firefox play when the codecs inside are supported (e.g. H.264/AAC, VP9, AV1).
const MEDIA_TYPES = {
  ".mkv": "video/webm",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".ts": "video/mp2t"
};

/** Stream a video for preview. Only files in the lookup table can be served. */
app.get("/api/media", (req, res) => {
  const filePath = String(req.query.path || "");
  if (!isKnownFile(filePath)) {
    return res.status(404).json({ error: "Unknown file" });
  }

  const type = MEDIA_TYPES[path.extname(filePath).toLowerCase()];
  if (type) res.setHeader("Content-Type", type);

  // sendFile handles Range requests, so seeking works.
  res.sendFile(filePath, { dotfiles: "allow" }, error => {
    if (error && !res.headersSent) {
      res.status(error.statusCode || 500).json({ error: "Unable to read file" });
    }
  });
});

/* ---------- Screenshots ---------- */

const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const FFPROBE_BIN = process.env.FFPROBE_BIN || "ffprobe";
const FRAMES_DIR = path.join(DATA_DIR, "frames");
const FRAME_WIDTH = 1280; // never upscaled beyond the video's own width
const frameTimes = new Map(); // path -> timestamps (seconds), so a reopen shows the same frames

/**
 * Files the player may serve: those in the lookup table, and video files inside
 * the Review libraries (a plain absolute path, no "..", under a configured folder).
 */
function isKnownFile(filePath) {
  if (Object.values(decisions.data.entries).some(entry => entry.path === filePath)) return true;
  if (!path.isAbsolute(filePath) || path.normalize(filePath) !== filePath || !isVideo(filePath)) return false;
  const settings = getReviewSettings();
  return REVIEW_LOCATIONS.some(l => settings[l.dirKey] && filePath.startsWith(path.resolve(settings[l.dirKey]) + path.sep));
}

function runCommand(bin, args, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    const chunks = [];
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(stderr.trim().split("\n").pop() || `${bin} exited with code ${code}`));
    });
  });
}

/**
 * A video from ?t=seconds on, converted while it plays, for what browsers can't play themselves
 * (HEVC, AVI, AC3 and DTS sound). It starts at exactly that time, as 0; to seek, ask for another t.
 */
app.get("/api/media/converted", (req, res) => {
  const filePath = String(req.query.path || "");
  const t = Math.max(0, Number(req.query.t) || 0);
  if (!isKnownFile(filePath)) return res.status(404).json({ error: "Unknown file" });

  const child = spawn(FFMPEG_BIN, [
    "-v", "error", "-nostdin",
    "-ss", String(t), "-i", filePath,
    "-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn",
    "-vf", "scale='trunc(min(1280,iw)/2)*2':-2,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", "48",
    "-c:a", "aac", "-ac", "2", "-b:a", "160k",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => (stderr = (stderr + chunk).slice(-2000)));
  child.stdout.once("data", chunk => {
    res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store", "Accept-Ranges": "none" });
    res.write(chunk);
    // It waits whenever the browser has enough, so it never gets far ahead.
    child.stdout.pipe(res);
  });
  const failed = message => {
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: message });
  };
  child.on("error", error => failed(error.message));
  child.on("close", () => failed(stderr.trim().split("\n").pop() || "Nothing to play at that time"));
  res.on("close", () => child.kill("SIGKILL")); // the player was closed, or went elsewhere
});

// Limit how many ffmpeg processes run at once (frames load in parallel).
let ffmpegRunning = 0;
const ffmpegQueue = [];
async function withFfmpegSlot(task) {
  if (ffmpegRunning >= 4) await new Promise(resolve => ffmpegQueue.push(resolve));
  ffmpegRunning++;
  try {
    return await task();
  } finally {
    ffmpegRunning--;
    ffmpegQueue.shift()?.();
  }
}

async function videoDuration(filePath) {
  const out = await runCommand(FFPROBE_BIN, [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath
  ]);
  const seconds = parseFloat(out.toString());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Unable to read video duration");
  return seconds;
}

function frameCacheDir(filePath) {
  const hash = crypto.createHash("sha1").update(filePath).digest("hex");
  return path.join(FRAMES_DIR, hash);
}

/** Pick `count` random times between 5% and 95% of the film, one per equal slice, sorted. */
function randomTimes(duration, count) {
  const start = duration * 0.05;
  const span = duration * 0.9;
  const slice = span / count;
  return Array.from({ length: count }, (_, i) => Math.floor(start + slice * i + Math.random() * slice));
}

/** List screenshot timestamps for a file. ?shuffle=1 picks a new random set. */
app.get("/api/frames", async (req, res) => {
  const filePath = String(req.query.path || "");
  if (!isKnownFile(filePath)) {
    return res.status(404).json({ error: "Unknown file" });
  }

  try {
    const count = Math.min(Math.max(parseInt(req.query.count, 10) || 10, 1), 30);
    let times = frameTimes.get(filePath);

    if (!times || req.query.shuffle || times.length !== count) {
      times = randomTimes(await videoDuration(filePath), count);
      frameTimes.set(filePath, times);
    }

    res.json({ times });
  } catch (error) {
    const message = error.code === "ENOENT"
      ? "ffprobe is not installed (needed for screenshots)."
      : `Unable to read video: ${error.message}`;
    res.status(500).json({ error: message });
  }
});

/** One JPEG screenshot at ?t=seconds, cached on disk. */
app.get("/api/frame", async (req, res) => {
  const filePath = String(req.query.path || "");
  const t = Math.max(0, parseInt(req.query.t, 10) || 0);
  if (!isKnownFile(filePath)) {
    return res.status(404).json({ error: "Unknown file" });
  }

  const dir = frameCacheDir(filePath);
  const file = path.join(dir, `${t}-w${FRAME_WIDTH}.jpg`);

  try {
    let image = await fs.readFile(file).catch(() => null);

    if (!image) {
      image = await withFfmpegSlot(() => runCommand(FFMPEG_BIN, [
        "-v", "error",
        "-ss", String(t), // seek before -i: fast keyframe seek
        "-i", filePath,
        "-frames:v", "1",
        "-vf", `scale='min(${FRAME_WIDTH},iw)':-2`,
        "-q:v", "3",
        "-f", "image2pipe",
        "-vcodec", "mjpeg",
        "pipe:1"
      ], { timeout: 60000 }));

      if (!image.length) throw new Error("No frame at that time");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, image);
    }

    res.setHeader("Cache-Control", "private, max-age=86400");
    res.type("jpeg").send(image);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ---------- Review: categorisation status of a library folder ---------- */

app.get("/api/review", async (req, res) => {
  const dir = String(req.query.dir || "").trim();
  if (!dir || !path.isAbsolute(dir)) {
    return res.status(400).json({ error: "Choose a folder: a full path starting with /" });
  }
  try {
    const library = await reviewLibrary(dir);
    const settings = getReviewSettings();
    const location = REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === library.dir);
    await fillKidFriendly(library.movies, settings);
    library.movies = library.movies.map(row => decorateRow(row, location, settings));
    if (location) library.counts.wrongPath = library.movies.filter(m => m.pathIssues?.length).length;
    res.json(library);
  } catch (error) {
    const status = error.code === "ENOENT" || error.code === "ENOTDIR" ? 404 : 500;
    const message = status === 404 ? `Not a folder: ${dir}` : error.message;
    res.status(status).json({ error: message });
  }
});

/**
 * Runtime, studio and series for library titles, which info.yaml doesn't record:
 * ?ids=movie:862,tv:1399 → { "movie:862": { runtime, studios, collection, … } | null }.
 */
app.get("/api/details", async (req, res) => {
  if (!tmdb.configured) return res.json({});
  const keys = [...new Set(String(req.query.ids || "").split(",").filter(k => /^(movie|tv):\d+$/.test(k)))].slice(0, 100);
  const language = languageCode(req.query.language);
  const out = {};
  await Promise.all(keys.map(async key => {
    const [kind, id] = key.split(":");
    try {
      out[key] = choiceOf(await (kind === "tv" ? tmdb.tvShow(Number(id), { language }) : tmdb.movie(Number(id), { language })));
    } catch {
      out[key] = null;
    }
  }));
  res.json(out);
});

/**
 * The library folder and one of its folders from a request, checked; throws a readable error.
 * With allowLoose, also a video file directly in the library folder (`loose`: folderPath is the file).
 */
async function reviewTarget({ dir, folder }, { allowLoose = false } = {}) {
  dir = String(dir || "").trim();
  folder = String(folder || "");
  if (!dir || !path.isAbsolute(dir)) throw new Error("Choose a folder: a full path starting with /");
  if (!folder || folder.includes("/") || folder === "." || folder === "..") throw new Error("Invalid folder name");
  const folderPath = path.join(path.resolve(dir), folder);
  const loose = allowLoose && isVideo(folder) && Boolean((await fs.lstat(folderPath).catch(() => null))?.isFile());
  if (!loose && !(await fs.stat(folderPath).catch(() => null))?.isDirectory()) throw new Error(`Not a folder: ${folderPath}`);
  return { dir: path.resolve(dir), folder, folderPath, loose };
}

/**
 * The video file `file` (relative) in a title's folder, to be matched on its own, as
 * { path, sub, only }. only: it is the one video there, so it is the title itself.
 */
async function videoInTitle(folderPath, file) {
  const full = path.resolve(folderPath, String(file));
  const outside = () => new Error("That is outside this title's folder");
  if (!full.startsWith(folderPath + path.sep)) throw outside();
  if (!isVideo(full) || !(await fs.lstat(full).catch(() => null))?.isFile()) throw new Error(`Not a video file: ${full}`);
  // No symlinked folder on the way may lead elsewhere.
  const [root, parent] = await Promise.all([fs.realpath(folderPath), fs.realpath(path.dirname(full))]);
  if (parent !== root && !parent.startsWith(root + path.sep)) throw outside();
  const videos = await listVideoFiles(folderPath, { recursive: true });
  return { path: full, sub: path.relative(folderPath, full), only: videos.length === 1 && videos[0] === full };
}

/**
 * Bring a title's info.yaml up to date after one of its videos was matched as something else and
 * moved out, and remove the subfolders that left empty (from `emptied` up).
 */
async function refreshAfterLeaving(folderPath, kind, emptied) {
  for (let dir = emptied; dir.startsWith(folderPath + path.sep); dir = path.dirname(dir)) {
    if (!(await fs.rmdir(dir).then(() => true, () => false))) break; // not empty
  }
  if (kind === "tv") return rescanShow(folderPath);
  try {
    const info = await readInfoYaml(folderPath);
    const { mainVideo, videos } = await reviewFolder(path.dirname(folderPath), path.basename(folderPath), { sizes: false });
    if (!info || !mainVideo) return;
    const main = path.join(folderPath, mainVideo);
    const { info: probe, broken } = await probeFile(main);
    await updateInfoYaml(folderPath, await fileFields(folderPath, main, probe, { broken, info }), { careful: true });
    await recordEnglish(main, { alone: videos === 1 });
  } catch (error) {
    console.warn(`[review] could not update the info.yaml of ${folderPath}: ${error.message}`);
  }
}

/**
 * Give a loose video file a folder of its own, next to it, with the subtitles named after it,
 * so it can be moved like any title. Returns { folder, restore }: restore() puts back whatever
 * is still in that folder (the match didn't go through) and removes it.
 */
async function wrapLooseFile(filePath) {
  const folder = `${filePath.slice(0, -path.extname(filePath).length)}.incoming-${Date.now()}`;
  const inFolder = path.join(folder, path.basename(filePath));
  const subtitles = await findSubtitles(filePath, inFolder, { owned: false });
  const files = [{ from: filePath, to: inFolder }, ...subtitles];
  const moved = [];
  const restore = async () => {
    for (const { from, to } of moved) {
      if (!(await fs.lstat(to).catch(() => null))) continue; // it went where it belongs
      if (await fs.lstat(from).catch(() => null)) console.warn(`[review] ${from} is taken: left ${to} where it is`);
      else await fs.rename(to, from).catch(error => console.warn(`[review] could not put ${to} back: ${error.message}`));
    }
    await fs.rmdir(folder).catch(() => {}); // only when empty
  };
  await fs.mkdir(folder);
  try {
    for (const file of files) {
      await fs.rename(file.from, file.to);
      moved.push(file);
    }
  } catch (error) {
    await restore();
    throw error;
  }
  return { folder, restore };
}

/**
 * Look a library folder up again, as a movie and as a TV show. The names come
 * from the folder, its video files, and the original release name recorded in
 * info.yaml (often the most telling). With ?file=, only that video file in it is looked up, by its own name.
 */
app.get("/api/review/rematch", async (req, res) => {
  if (!tmdb.configured) return res.status(400).json({ error: "No TheMovieDB API key (TMDB_API_KEY)." });
  const controller = new AbortController();
  req.on("close", () => controller.abort());
  const { signal } = controller;
  try {
    const target = await reviewTarget(req.query, { allowLoose: true });
    const { dir } = target;
    const file = req.query.file && !target.loose ? await videoInTitle(target.folderPath, req.query.file) : null;
    const folderPath = file?.path ?? target.folderPath;
    const loose = target.loose || Boolean(file);
    const title = loose ? baseName(folderPath) : path.basename(folderPath);
    const language = languageCode(req.query.language);
    const info = await readInfoYaml(folderPath).catch(() => null);
    const videos = (await listVideoFiles(folderPath, { recursive: true, signal })).slice(0, 300);
    const lead = videos[0] || path.join(folderPath, `${title}.mkv`);
    const roots = [dir];

    const movieNames = [];
    if (info?.original_file?.name) movieNames.push(baseName(info.original_file.name));
    if (info?.original_file?.folder) movieNames.push(info.original_file.folder);
    movieNames.push(title);
    if (videos[0]) movieNames.push(baseName(videos[0]));
    const showNames = videos.length ? showNamesForFiles(videos, roots) : [];
    if (!showNames.length) showNames.push(title);

    const [movies, shows] = await Promise.all([
      lookUp(lead, { language, roots, signal, kind: "movie", names: [...new Set(movieNames)] }),
      lookUp(lead, { language, roots, signal, kind: "tv", names: showNames })
    ]);
    const candidates = [
      ...movies.candidates.slice(0, 8).map(c => ({ ...c, kind: "movie" })),
      ...shows.candidates.slice(0, 8).map(c => ({ ...c, kind: "tv" }))
    ].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.popularity || 0) - (a.popularity || 0));

    res.json({
      queries: [...new Set([...movies.queries, ...shows.queries])],
      guess: movies.guess || shows.guess || null,
      candidates,
      error: movies.error || shows.error || undefined
    });
  } catch (error) {
    if (!signal.aborted) res.status(400).json({ error: error.message });
  }
});

/* ---------- Review: settings and library overview ---------- */

const REVIEW_LOCATIONS = [
  { key: "movies", label: "Movies (adults)", kind: "movie", kids: false, dirKey: "moviesDir" },
  { key: "kidsMovies", label: "Movies (kids)", kind: "movie", kids: true, dirKey: "kidsMoviesDir" },
  { key: "tv", label: "TV (adults)", kind: "tv", kids: false, dirKey: "tvDir" },
  { key: "kidsTv", label: "TV (kids)", kind: "tv", kids: true, dirKey: "kidsTvDir" }
];

const getReviewSettings = () => ({ ...REVIEW_DEFAULTS, ...reviewSettings.data });

function validateReviewSettings(body) {
  const out = {};
  for (const { label, dirKey } of REVIEW_LOCATIONS) {
    const dir = typeof body?.[dirKey] === "string" ? body[dirKey].trim().replace(/(?<=.)\/+$/, "") : "";
    if (dir && !path.isAbsolute(dir)) throw new Error(`The ${label} folder must be a full path (starting with /)`);
    out[dirKey] = dir;
  }
  const used = REVIEW_LOCATIONS.map(l => out[l.dirKey]).filter(Boolean);
  if (new Set(used).size !== used.length) throw new Error("Each library folder must be different");
  for (const [key, tv, label] of [["movieFormat", false, "Movies"], ["tvFormat", true, "TV"]]) {
    const format = typeof body?.[key] === "string" && body[key].trim() ? body[key].trim() : "{plex}";
    validateFormat(format, { tv });
    // Check it gives each title its own folder, with a sample movie/episode.
    const sample = { id: 1, name: "Sample", year: 2000 };
    const episode = tv ? { season: 1, episodes: [1], titles: ["Pilot"] } : null;
    try {
      libraryRelative(format, "/x/sample.mkv", sample, {}, episode);
    } catch (error) {
      throw new Error(`${label} naming convention: ${error.message}`);
    }
    out[key] = format;
  }
  for (const [key, all, label] of [["kidsMovieRatings", MOVIE_RATINGS, "movie"], ["kidsTvRatings", TV_RATINGS, "TV"]]) {
    const list = Array.isArray(body?.[key]) ? body[key].map(String) : REVIEW_DEFAULTS[key];
    const unknown = list.filter(r => !all.includes(r));
    if (unknown.length) throw new Error(`Unknown ${label} rating: ${unknown.join(", ")}`);
    out[key] = all.filter(r => list.includes(r)); // in the usual order
  }
  return out;
}

app.get("/api/review/config", (req, res) => {
  res.json({ ...getReviewSettings(), locations: REVIEW_LOCATIONS, ratingOptions: { movie: MOVIE_RATINGS, tv: TV_RATINGS } });
});

/**
 * Save the library settings. The automatic kid_friendly values (auto_*) are worked out
 * again with the new kids ratings, and titles whose value changed move to the kids
 * library or out of it. With dryRun, only lists those changes (nothing is saved).
 */
app.put("/api/review/config", changesFiles("Saving the library settings", async (req, res) => {
  try {
    const data = validateReviewSettings(req.body);
    const next = { ...REVIEW_DEFAULTS, ...data };
    const changes = await kidsChanges(next);
    const shown = changes.filter(c => c.changed).map(c => ({
      library: c.location.label,
      folder: c.row.folder,
      name: c.row.name,
      to: c.to,
      moveTo: c.move?.location.label || null
    }));
    if (req.body?.dryRun) return res.json({ dryRun: true, kids: shown });

    reviewSettings.data = data;
    await reviewSettings.save();
    const kids = { updated: 0, moved: [], failed: [] };
    for (const c of changes) {
      try {
        await applyKids(c.row, c.to, c.move);
        if (c.changed) kids.updated += 1;
        if (c.move) kids.moved.push({ folder: c.row.folder, to: c.move.location.label });
      } catch (error) {
        kids.failed.push(`${c.row.folder}: ${error.message}`);
      }
    }
    res.json({ ...getReviewSettings(), locations: REVIEW_LOCATIONS, ratingOptions: { movie: MOVIE_RATINGS, tv: TV_RATINGS }, kids });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}));

/**
 * Set a title's kid friendly status by hand ("yes" / "no": manual_yes / manual_no) or
 * give it back to the ratings ("auto"), then move it to the kids library or out of it
 * when it no longer fits where it is. With dryRun, only says what would happen.
 */
app.post("/api/review/kids", changesFiles("A move between libraries", async (req, res) => {
  try {
    const { dir, folder, folderPath } = await reviewTarget(req.body || {});
    const choice = String(req.body?.value || "");
    if (!["yes", "no", "auto"].includes(choice)) throw new Error("Invalid kid friendly value: use yes, no or auto");
    const settings = getReviewSettings();
    const row = await reviewFolder(dir, folder);
    if (!row.hasInfo || !row.tmdbId) throw new Error("Match this title first: its info.yaml has no match");
    const value = choice === "auto" ? kidFriendlyValue(kidsRated(row, settings)) : kidFriendlyValue(choice === "yes", true);
    const location = REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === dir);
    const move = kidsTarget(row, location, kidsOf(value), settings);
    if (req.body.dryRun) {
      const taken = move && Boolean(await fs.lstat(move.path).catch(() => null));
      return res.json({ dryRun: true, value, from: row.kidFriendly, move: move && { library: move.location.label, path: move.path, taken, merge: taken && (await sameShowAt(row, move.path)) } });
    }
    let moveError = null;
    try {
      await applyKids(row, value, move);
    } catch (error) {
      moveError = error.message;
    }
    const where = move && !moveError ? move.location : location;
    const updated = await reviewFolder(where ? settings[where.dirKey] : dir, folder);
    res.json({
      value,
      moved: Boolean(move) && !moveError,
      moveError,
      from: folderPath,
      to: updated.path,
      location: where?.key || null,
      row: decorateRow(updated, where, settings)
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}));

/** Each configured library folder with how many titles it has in each status. */
app.get("/api/review/locations", async (req, res) => {
  const settings = getReviewSettings();
  const locations = await Promise.all(
    REVIEW_LOCATIONS.map(async ({ key, label, kind, kids, dirKey }) => {
      const dir = settings[dirKey];
      const base = { key, label, kind, kids, dir };
      if (!dir) return base;
      try {
        const { total, counts, movies } = await reviewLibrary(dir, { sizes: false });
        const location = REVIEW_LOCATIONS.find(l => l.key === key);
        // Every title, for the search of all the libraries.
        const titles = movies.map(m => ({ ...m, ...checkPath(m, location, settings), dir: path.resolve(dir), library: key, libraryKind: kind }));
        const wrongPath = titles.filter(m => m.pathIssues?.length).length;
        // What needs resolving, for the summary: a title can be in two lists (broken and a mismatch).
        const issues = {
          not_categorised: titles.filter(m => m.status === "not_categorised"),
          broken: titles.filter(m => m.unreadable),
          mismatch: titles.filter(m => m.status === "mismatch")
        };
        return { ...base, total, counts: { ...counts, wrongPath }, titles, issues };
      } catch (error) {
        return { ...base, error: error.code === "ENOENT" ? `Folder not found: ${dir}` : error.message };
      }
    })
  );
  res.json({ locations });
});

/** The size of each configured library folder, { key: bytes } (null: unreadable). On its own: it can take a while. */
app.get("/api/review/sizes", async (req, res) => {
  const settings = getReviewSettings();
  const sizes = await Promise.all(REVIEW_LOCATIONS.filter(l => settings[l.dirKey]).map(async ({ key, dirKey }) => {
    const dir = await fs.realpath(settings[dirKey]).catch(() => null);
    return [key, dir && (await folderSize(dir))];
  }));
  res.json(Object.fromEntries(sizes));
});

/** The video files in a title's folder (for the screenshot/video player), in name order. */
app.get("/api/review/videos", async (req, res) => {
  try {
    const { folderPath } = await reviewTarget(req.query, { allowLoose: true });
    const videos = (await listVideoFiles(folderPath, { recursive: true })).slice(0, 500);
    const list = await Promise.all(videos.map(async v => ({
      path: v,
      name: path.relative(folderPath, v) || path.basename(v), // "": the title is this one file
      size: (await fs.stat(v).catch(() => null))?.size || 0
    })));
    res.json({ videos: list });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** reviewTarget, but only for folders of the configured libraries. */
async function libraryTarget(query, options) {
  const target = await reviewTarget(query, options);
  const settings = getReviewSettings();
  if (!REVIEW_LOCATIONS.some(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === target.dir)) {
    throw new Error("Not a library folder");
  }
  return target;
}

/** A title's info.yaml, parsed: { path, info } (info is null when it has none). */
app.get("/api/review/info", async (req, res) => {
  try {
    const { folderPath } = await libraryTarget(req.query, { allowLoose: true });
    res.json({ path: folderPath, info: await readInfoYaml(folderPath) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** Set a title's subtitle_priority, also for its downloads already in the daemon's queue. */
app.post("/api/review/subtitle-priority", changesFiles("Setting a subtitle priority", async (req, res) => {
  try {
    const value = String(req.body?.value || "");
    if (!SUBTITLE_PRIORITIES.includes(value)) throw new Error("Invalid subtitle priority: use high, normal or low");
    const { folderPath } = await libraryTarget(req.body || {});
    if (!(await readInfoYaml(folderPath))) throw new Error("This folder has no info.yaml");
    await updateInfoYaml(folderPath, { subtitle_priority: value });
    fetchJobs.prioritise(folderPath, value);
    res.json({ value });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}));

/**
 * Keep a title off a server: sets filter.<label> to false in its info.yaml (see lib/backup/filter.js).
 * Answers with the title's filter: { filter }.
 */
app.post("/api/review/filter", changesFiles("Adding a filter", async (req, res) => {
  try {
    const label = String(req.body?.label || "").trim();
    if (!LABEL_PATTERN.test(label)) throw new Error("A server's label has only letters, digits and underscores");
    const { folderPath } = await libraryTarget(req.body || {});
    const info = await readInfoYaml(folderPath);
    if (!info) throw new Error("This folder has no info.yaml");
    const current = info.filter && typeof info.filter === "object" && !Array.isArray(info.filter) ? info.filter : {};
    if (Object.keys(current).some(key => key.toLowerCase() === label.toLowerCase())) {
      throw new Error(`There already is a filter for ${label}`);
    }
    await updateInfoYaml(folderPath, { filter: { [label]: false } }, { careful: true });
    res.json({ filter: { ...current, [label]: false } });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}));

/**
 * Look for a title's missing English subtitles now, and download them without waiting for the
 * end of the day: { queued, yes, unknown, unreadable, skipped, inside, waiting } (how many videos
 * of each; inside: only in the video itself, which filesOnly in the request ignores; waiting: why they can't start yet, or null).
 */
app.post("/api/review/subtitle-fetch", async (req, res) => {
  try {
    const { dir, folder } = await libraryTarget(req.body || {});
    if (!openSubtitles.configured) throw new Error("Add OPENSUBTITLES_API_KEY to .env first");
    if (!daemon.running) throw new Error("The daemon is off in this server");
    const filesOnly = req.body.filesOnly === true;
    const row = await reviewFolder(dir, folder, { sizes: false });
    if (!canFetch(row)) throw new Error("Match this title first: its match isn't sure");
    const { jobs, ...counts } = await scanJobs.checkNow(row, { filesOnly });
    // Also those skipped or done before: they were asked for again, and there are no subtitles now.
    for (const job of jobs) {
      if (job.state === "running") continue;
      if (filesOnly) queue.update(job, { filesOnly });
      fetchJobs.actions.retry(job);
    }
    daemon.wake();
    const blocked = limits.blocked(PROVIDER);
    const waiting = queue.data.paused ? "the daemon is paused"
      : blocked ? blocked.reason
      : daemon.current ? "the daemon finishes what it is doing first" : null;
    res.json({ queued: jobs.length, ...counts, waiting });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** What is in a title's folder, or in its subfolder ?sub=Season 01: folders first, then files. */
app.get("/api/review/files", async (req, res) => {
  try {
    const { folder, folderPath, loose } = await libraryTarget(req.query, { allowLoose: true });
    if (loose) {
      const { size, mtimeMs } = await fs.stat(folderPath);
      return res.json({ sub: "", entries: [{ name: folder, path: folderPath, dir: false, video: true, size, modified: mtimeMs }] });
    }
    const target = path.resolve(folderPath, String(req.query.sub || "."));
    // Neither ".." nor a symlink may lead out of the title's folder.
    const inside = (root, p) => p === root || p.startsWith(root + path.sep);
    if (!inside(folderPath, target) || !inside(await fs.realpath(folderPath), await fs.realpath(target))) {
      throw new Error("That is outside this title's folder");
    }
    const entries = await Promise.all((await fs.readdir(target)).map(async name => {
      const full = path.join(target, name);
      const stat = await fs.stat(full).catch(() => null); // null: a broken link
      const dir = Boolean(stat?.isDirectory());
      return {
        name,
        path: full,
        dir,
        video: !dir && isVideo(name),
        size: dir ? await folderSize(full) : stat?.size ?? null, // a folder: everything in it
        modified: stat?.mtimeMs ?? null
      };
    }));
    entries.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    res.json({ sub: path.relative(folderPath, target), entries });
  } catch (error) {
    res.status(400).json({ error: error.code === "ENOENT" ? "That folder no longer exists" : error.message });
  }
});

/* ---------- Review: reanalyse ---------- */

/** Start Re-Analyse of a library ("movies", "tv" or "all"). It runs here, whether or not the page stays open. */
app.post("/api/review/reanalysis", async (req, res) => {
  try {
    const { library, matching, subtitles, keepConfirmed, language } = req.body || {};
    if (!["all", "movies", "tv"].includes(library)) throw new Error("Unknown library");
    if (matching && !tmdb.configured) throw new Error("No TheMovieDB API key (TMDB_API_KEY).");
    await reanalysis.start(library, {
      matching: Boolean(matching), subtitles: Boolean(subtitles), keepConfirmed: keepConfirmed !== false, language: String(language || "English")
    });
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** Re-Analyse one title, and wait for it: { result, row } (row: its Review row, when something about it changed). */
app.post("/api/review/reanalysis/title", async (req, res) => {
  try {
    const { matching, subtitles, keepConfirmed, language } = req.body || {};
    const { dir, folder } = await libraryTarget(req.body || {}, { allowLoose: true });
    if (matching && !tmdb.configured) throw new Error("No TheMovieDB API key (TMDB_API_KEY).");
    const settings = getReviewSettings();
    const { kind } = REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === dir);
    res.json(await reanalysis.analyseOne({ dir, folder, kind, library: kind === "tv" ? "tv" : "movies" }, {
      matching: Boolean(matching), subtitles: Boolean(subtitles), keepConfirmed: keepConfirmed !== false, language: String(language || "English")
    }));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** How it is going, and what was found since the answer with this ?since= token (see Reanalysis.status). */
app.get("/api/review/reanalysis", (req, res) => {
  res.json(reanalysis.status(req.query.since));
});

app.post("/api/review/reanalysis/stop", async (req, res) => {
  await reanalysis.stop();
  res.json({ ok: true });
});

/** Throw away what was found in a library. */
app.post("/api/review/reanalysis/clear", async (req, res) => {
  try {
    await reanalysis.clear(String(req.body?.library || ""));
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** The titles of a library ("movies", "tv" or "all"), for Re-Analyse. */
async function reanalysisTitles(library) {
  const settings = getReviewSettings();
  const locations = REVIEW_LOCATIONS
    .map(l => ({ kind: l.kind, library: l.kind === "tv" ? "tv" : "movies", dir: settings[l.dirKey] }))
    .filter(l => l.dir && (library === "all" || l.library === library));
  const lists = await Promise.all(locations.map(async l => {
    // One folder that can't be read doesn't keep the others from being done.
    const { dir, movies } = await reviewLibrary(l.dir, { sizes: false }).catch(() => ({ movies: [] }));
    return movies.map(m => ({ dir, folder: m.folder, kind: l.kind, library: l.library }));
  }));
  return lists.flat();
}

/** Once a request that moves, deletes or matches a title went through, what Re-Analyse found out about it no longer counts. */
function forgetReanalysis(req, res) {
  const { dir, folder, dryRun } = req.body || {};
  if (dryRun || !dir || !folder) return;
  res.on("finish", () => {
    if (res.statusCode === 200) reanalysis.forget(path.join(path.resolve(String(dir)), String(folder)));
  });
}

/**
 * Re-Analyse one title. Always the basics: is its info.yaml all right, are the video files,
 * and are the details info.yaml keeps up to date. With `matching` also its match, and with
 * `subtitles` its subtitles.
 */
async function reanalyseTitle(target, { matching, subtitles, keepConfirmed, ...options }, signal) {
  const { dir, folder, folderPath, loose } = await reviewTarget(target, { allowLoose: true });
  const language = languageCode(options.language);
  // An info.yaml with something in it that would be lost is left as it is.
  const check = await checkInfoYaml(folderPath);
  const info = await readInfoYaml(folderPath).catch(() => null);
  const kind = info?.type === "tv" || (!info?.type && target.kind === "tv") ? "tv" : "movie";
  const title = {
    dir, folder, folderPath, loose, info, kind, language, signal,
    videos: await videosBySize(folderPath, kind, signal),
    writable: check.writable
  };
  // The movie itself; a show's are all read for its lowest quality one.
  title.file = kind === "movie" && title.videos.length ? await probeFile(title.videos[0]) : { info: {}, broken: false };
  signal.throwIfAborted();

  const basic = await reanalyseBasics(title);
  const { updated: rematched, ...match } = matching ? await reanalyseMatch(title, { keepConfirmed }) : {};
  if (match.verdict === "agrees") delete match.candidates; // only needed to pick another one
  const updated = { ...basic.updated, ...rematched };
  const found = subtitles ? await reanalyseSubtitles(title) : undefined;
  const changed = Object.keys(updated).length > 0;
  return {
    folder,
    kind,
    ...match,
    problems: check.writable ? (await checkInfoYaml(folderPath)).problems : check.problems, // some may be put right by now
    subtitles: found,
    updated: changed ? updated : null,
    updateError: basic.error,
    row: changed || found ? await reviewFolder(dir, folder) : undefined
  };
}

/** A title's video files: a movie's largest first, a show's in name order. */
async function videosBySize(folderPath, kind, signal) {
  const videos = await listVideoFiles(folderPath, { recursive: true, signal });
  if (kind === "tv") return videos;
  const sized = await Promise.all(videos.map(async v => ({ v, size: (await fs.stat(v).catch(() => null))?.size || 0 })));
  return sized.sort((a, b) => b.size - a.size).map(s => s.v);
}

/**
 * Re-Analyse, the basics: the quality of the video files, the details from TheMovieDB (the
 * match itself stays) and the layout of info.yaml: { updated, error }, updated being what
 * changed (see infoYamlChanges).
 */
async function reanalyseBasics({ folderPath, loose, info, kind, language, signal, videos, file, writable }) {
  const updated = {};
  let error;
  if (loose || !writable) return { updated };
  if (kind === "tv") {
    // With or without a match.
    try {
      Object.assign(updated, await updateShowQuality(folderPath, { signal }));
    } catch (err) {
      if (signal.aborted) throw err;
      error = `Could not save the video quality: ${err.message}`;
    }
  }
  if (!info) return { updated, error };
  try {
    const values = {};
    const id = Number(info.the_movie_db?.id) || null;
    if (id && tmdb.configured) {
      try {
        const matchedAs = info.type === "tv" ? "tv" : "movie"; // only TV matches have a type
        const details = matchedAs === "tv" ? await tmdb.tvShow(id, { language, signal }) : await tmdb.movie(id, { language, signal });
        Object.assign(values, infoFields(details, matchedAs, getReviewSettings(), {
          hadType: Boolean(info.type),
          kidFriendly: parseKidFriendly(info.kid_friendly)
        }));
      } catch (err) {
        if (signal.aborted) throw err;
        error = `Could not get its details from TheMovieDB: ${err.message}`; // the rest can still be checked
      }
    }
    // Matched before matched_on was recorded: dated from now on.
    if (id && !info.matching?.matched_on) values.matching = { matched_on: infoDate() };
    if (kind === "movie" && videos.length) Object.assign(values, await fileFields(folderPath, videos[0], file.info, { broken: file.broken, info }));
    const changes = await infoYamlChanges(folderPath, values);
    if (Object.keys(changes).length) {
      await updateInfoYaml(folderPath, values);
      Object.assign(updated, changes);
    } else if (await tidyInfoYaml(folderPath)) updated.layout = { from: "not the usual one", to: "put in order" };
  } catch (err) {
    if (signal.aborted) throw err;
    error = `Could not update info.yaml: ${err.message}`;
  }
  return { updated, error };
}

/**
 * Re-Analyse, the match: look a title's folder up again the way a new scan would, and say
 * whether the current rules would pick the match recorded in its info.yaml:
 *   agrees    - they would pick the same title
 *   differs   - they would pick a different title
 *   unsure    - they would not pick anything without asking (the recorded one is among the options)
 *   notfound  - the recorded title is not among the options at all
 * Unless keepConfirmed is off, a title someone confirmed stays confirmed.
 */
async function reanalyseMatch({ dir, folder, folderPath, loose, info, kind, language, signal, videos, file, writable }, { keepConfirmed }) {
  const title = loose ? baseName(folder) : folder;
  const roots = [dir];
  const lead = videos[0] || path.join(folderPath, `${title}.mkv`);
  let names;
  if (kind === "movie") {
    names = [];
    if (info?.original_file?.name) names.push(baseName(info.original_file.name));
    if (info?.original_file?.folder) names.push(info.original_file.folder);
    names.push(title);
    if (videos[0]) names.push(baseName(videos[0]));
  } else {
    names = videos.length ? showNamesForFiles(videos.slice(0, 300), roots) : [];
    if (!names.length) names.push(title);
  }

  const result = await lookUp(lead, { language, roots, signal, kind, names: [...new Set(names)] });
  const candidates = result.candidates.slice(0, 8).map(c => ({ ...c, kind }));
  // The original release name carries the year the first match was made with.
  const yearSource = info?.original_file?.name ? path.join(folderPath, info.original_file.name) : lead;
  const auto = autoChoice(yearSource, candidates, file.info);

  const recordedId = Number(info?.the_movie_db?.id) || null;
  const recordedKind = info?.type === "tv" ? "tv" : "movie";
  const sameAsRecorded = c => c.id === recordedId && c.kind === recordedKind;
  let verdict;
  if (auto && recordedId) verdict = sameAsRecorded(auto.choice) ? "agrees" : "differs";
  else if (recordedId) verdict = candidates.some(sameAsRecorded) ? "unsure" : "notfound";
  else verdict = auto ? "differs" : "notfound";

  // A match the current rules would have asked about needs a look: only suggested from now on.
  // Mismatch titles keep theirs (already flagged); confirmed ones too unless keepConfirmed is off.
  let updated = null;
  const status = reviewStatus(info);
  if (writable && verdict === "unsure" && (status === "auto" || (status === "confirmed" && !keepConfirmed))) {
    const values = { matching: matchingFor("review", "Re-Analysis would not pick this match without asking") };
    updated = await infoYamlChanges(folderPath, values);
    await updateInfoYaml(folderPath, values);
  }
  return {
    verdict,
    recorded: recordedId ? { id: recordedId, kind: recordedKind, name: info?.name || null, year: Number(info?.year) || null } : null,
    auto: auto ? { id: auto.choice.id, kind, name: auto.choice.name, year: auto.choice.year ?? null, score: auto.choice.score ?? null, reason: auto.reason } : null,
    queries: result.queries,
    guess: result.guess || null,
    candidates,
    error: result.error || undefined,
    updated
  };
}

/**
 * Re-Analyse, the subtitles: mark those that read as English but don't say
 * their language, note in info.yaml which there are, and have the daemon fit the timing
 * of those not checked yet (that can take a while, so it isn't waited for). Missing ones
 * are queued for download, as every night. Returns how many videos and files of each, or { note }.
 */
async function reanalyseSubtitles({ dir, folder, loose, signal, writable }) {
  if (loose) return { note: "Subtitles not checked: match it first" };
  if (!writable) return { note: "Subtitles not checked: info.yaml has to be put right first" };
  try {
    const row = await reviewFolder(dir, folder, { sizes: false });
    // Without a daemon here, the queue may be another server's: it is left alone.
    const enqueue = daemon.running;
    const { jobs, ...counts } = await scanJobs.checkNow(row, { signal, mark: true, enqueue: enqueue && canFetch(row) });
    const timing = await syncJobs.plan(row, { signal, enqueue });
    if (timing.queued) daemon.wake();
    return { ...counts, missing: jobs.length + counts.skipped, downloads: jobs.length, timing, daemon: enqueue };
  } catch (error) {
    signal.throwIfAborted();
    return { note: `Subtitles could not be checked: ${error.message}` };
  }
}

/**
 * Set the match status (see matching.js) of several titles in one library, e.g. mark reanalysed
 * ones as mismatch. `reasons`: why they need a look, by folder.
 */
app.post("/api/review/match-status", async (req, res) => {
  try {
    const status = String(req.body?.status || "");
    if (!REVIEW_STATUSES.includes(status) || status === "not_categorised") throw new Error("Invalid match status");
    const reasons = new Map(Object.entries(req.body.reasons || {}));
    const folders = Array.isArray(req.body?.folders) ? req.body.folders.map(String) : [];
    if (!folders.length) throw new Error("No folders given");
    const rows = [];
    const failed = [];
    for (const folder of folders) {
      try {
        const { dir, folderPath } = await reviewTarget({ dir: req.body.dir, folder });
        if (!(await readInfoYaml(folderPath))) throw new Error("no info.yaml");
        await updateInfoYaml(folderPath, { matching: matchingFor(status, reasons.has(folder) ? String(reasons.get(folder)).slice(0, 300) : null) });
        rows.push(await reviewFolder(dir, folder));
      } catch (error) {
        failed.push(`${folder}: ${error.message}`);
      }
    }
    res.json({ rows, failed });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/**
 * Check a title's video files again (were the broken ones fixed or downloaded since?) and
 * record the result in its info.yaml: { unreadable: { count, total, files } or null }.
 */
app.post("/api/review/recheck", async (req, res) => {
  try {
    const { dir, folder, folderPath } = await libraryTarget(req.body || {});
    const info = await readInfoYaml(folderPath);
    if (info?.type === "tv") {
      // As below: without a result, the old one isn't one to delete files by.
      if (!(await lowestQuality(folderPath))) throw new Error("The video files could not be checked");
      await updateShowQuality(folderPath);
    } else if (info) {
      const main = await mainVideoOf(folderPath);
      if (main) {
        const { info: probe, broken } = await probeFile(main);
        const values = await fileFields(folderPath, main, probe, { broken, info });
        // Nothing to go by (a timeout, no ffprobe): deciding what to delete on the old result isn't safe.
        if (!values.file) throw new Error("The video file could not be checked");
        await updateInfoYaml(folderPath, values);
      }
    }
    const { unreadable } = await reviewFolder(dir, folder, { sizes: false });
    res.json({ unreadable });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/* ---------- Review: delete a title ---------- */

/** A folder inside one of the configured libraries (never a library itself), or a loose file with allowLoose; throws otherwise. */
async function deletableFolder(body, options) {
  const { dir, folder, folderPath } = await reviewTarget(body, options);
  const settings = getReviewSettings();
  const library = REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === dir);
  if (!library) throw new Error("Only folders in the libraries set in the Library settings can be deleted");
  if (path.dirname(folderPath) !== dir) throw new Error("Invalid folder");
  return { dir, folder, folderPath, library };
}

/** What deleting a folder would remove: file count, total size and the first few files. */
async function folderContents(folderPath) {
  const files = [];
  let bytes = 0;
  const visit = async dir => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else {
        files.push(path.relative(folderPath, full));
        bytes += (await fs.lstat(full).catch(() => null))?.size || 0;
      }
    }
  };
  // A symlinked title folder: only the link itself is removed.
  const stat = await fs.lstat(folderPath);
  if (stat.isSymbolicLink()) return { files: 0, bytes: 0, sample: [], symlink: true };
  if (stat.isFile()) return { files: 1, bytes: stat.size, sample: [] }; // a loose video
  await visit(folderPath);
  files.sort();
  return { files: files.length, bytes, sample: files.slice(0, 15) };
}

app.get("/api/review/folder", async (req, res) => {
  try {
    const { folderPath, library } = await deletableFolder(req.query, { allowLoose: true });
    res.json({ path: folderPath, library: library.label, ...(await folderContents(folderPath)) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** Delete a title's folder and everything in it. Permanent: the page asks for confirmation first. */
app.delete("/api/review/folder", changesFiles("Deleting a title", async (req, res) => {
  forgetReanalysis(req, res);
  try {
    if (activeJob?.kind === "execution") throw new Error("A rename is being executed. Wait for it to finish.");
    const { folderPath } = await deletableFolder(req.body || {}, { allowLoose: true });
    const contents = await folderContents(folderPath);
    await fs.rm(folderPath, { recursive: true });
    console.log(`[review] deleted ${folderPath} (${contents.files} files, ${contents.bytes} bytes)`);
    res.json({ deleted: folderPath, ...contents });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}));

/** A file or folder inside a title's folder (never that folder itself), and what deleting it removes. */
async function deletableEntry(body) {
  const target = await deletableFolder(body);
  const sub = String(body.sub || "");
  const entryPath = path.resolve(target.folderPath, sub);
  const outside = () => new Error("That is outside this title's folder");
  if (!entryPath.startsWith(target.folderPath + path.sep)) throw outside();
  const stat = await fs.lstat(entryPath).catch(() => null);
  if (!stat) throw new Error("It no longer exists");
  // No symlinked folder on the way may lead elsewhere. The entry itself may be a link: only the link is removed.
  const [root, parent] = await Promise.all([fs.realpath(target.folderPath), fs.realpath(path.dirname(entryPath))]);
  if (parent !== root && !parent.startsWith(root + path.sep)) throw outside();
  const contents = stat.isDirectory()
    ? await folderContents(entryPath)
    : { files: 1, bytes: stat.size, sample: [], symlink: stat.isSymbolicLink() };
  return { ...target, entryPath, isDir: stat.isDirectory(), contents };
}

/** What deleting one file or subfolder (?sub=) of a title would remove. */
app.get("/api/review/entry", async (req, res) => {
  try {
    const { entryPath, isDir, contents } = await deletableEntry(req.query);
    res.json({ path: entryPath, dir: isDir, ...contents });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** Delete one file or subfolder of a title. Permanent: the page asks for confirmation first. */
app.delete("/api/review/entry", changesFiles("Deleting a file", async (req, res) => {
  try {
    if (activeJob?.kind === "execution") throw new Error("A rename is being executed. Wait for it to finish.");
    const { dir, folder, folderPath, library, entryPath, isDir, contents } = await deletableEntry(req.body || {});
    await fs.rm(entryPath, { recursive: isDir });
    console.log(`[review] deleted ${entryPath} (${contents.files} files, ${contents.bytes} bytes)`);
    // The show's lowest quality file is gone: find the next one.
    if (library.kind === "tv") {
      const lowest = (await readInfoYaml(folderPath).catch(() => null))?.lowest_quality?.file;
      if (lowest && !(await fs.lstat(path.join(folderPath, lowest)).catch(() => null))) await rescanShow(folderPath);
    } else {
      await refreshSubtitleLanguages(folderPath); // it may have been a subtitle
      const { mainVideo, videos } = await reviewFolder(dir, folder, { sizes: false });
      if (mainVideo) await recordEnglish(path.join(folderPath, mainVideo), { alone: videos === 1 });
    }
    const row = decorateRow(await reviewFolder(dir, folder), library, getReviewSettings());
    res.json({ deleted: entryPath, ...contents, row });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}));

/* ---------- Review: is each title where its match says it should be? ---------- */

// What an info.yaml tells us, so the only bindings a path can be checked with.
const CHECKABLE_BINDINGS = new Set(["n", "y", "ny", "primaryTitle", "id", "tmdbid", "certification", "ext", "fn", "plex", "kodi", "jellyfin", "emby"]);
const TV_FILE_BINDINGS = new Set(["s", "s00", "e", "e00", "s00e00", "sxe", "t", "airdate"]);

function formatBindings(format) {
  return parseFormat(format).flatMap(part => (part.terms || []).filter(t => t.binding).map(t => t.binding));
}

/**
 * Compare a title's folder (and, for movies, its main video) with the path the
 * naming convention gives from its info.yaml, and its library with its kind and
 * rating. Returns { pathIssues: [...], expected: { folder, file } } or {} when
 * there is nothing to check against (no info.yaml match).
 */
function checkPath(row, location, settings) {
  if (!row.hasInfo || !row.tmdbId || !row.name) return {};
  const tv = row.kind === "tv";
  const issues = [];

  const mainDir = tv ? settings.tvDir : settings.moviesDir;
  const kidsDir = tv ? settings.kidsTvDir : settings.kidsMoviesDir;
  const libraryLabel = kids => REVIEW_LOCATIONS.find(l => l.kind === (tv ? "tv" : "movie") && l.kids === kids).label;
  if (location.kind !== row.kind) {
    issues.push(`Matched as a ${tv ? "TV show" : "movie"}: belongs in ${tv ? "TV" : "Movies"}`);
  } else if (mainDir && kidsDir && (isManualKids(row.kidFriendly) || row.ratings?.length || row.rating)) {
    const kids = effectiveKids(row, settings);
    if (kids !== location.kids) {
      const why = isManualKids(row.kidFriendly)
        ? `Marked ${kids ? "kid friendly" : "not kid friendly"} by hand`
        : `Rated ${row.ratings?.length ? row.ratings.join(", ") : row.rating}`;
      issues.push(`${why}: belongs in ${libraryLabel(kids)}`);
    }
  }

  const format = tv ? settings.tvFormat : settings.movieFormat;
  const match = { id: row.tmdbId, name: row.name, year: row.year, certification: row.rating || null };
  const unknown = formatBindings(format).filter(b => !CHECKABLE_BINDINGS.has(b) && !(tv && TV_FILE_BINDINGS.has(b)));
  // Bindings info.yaml has no value for (resolution, IMDb id, …) would be dropped and give false alarms.
  if (unknown.length) return { pathIssues: issues, expected: null, pathNote: `Names not checked: the naming convention uses {${unknown.join("}, {")}}` };

  let expected;
  try {
    if (tv) {
      const rel = libraryRelative(format, path.join(row.path, "x.mkv"), match, {}, { season: 1, episodes: [1], titles: [] });
      expected = { folder: rel.split("/")[0], file: null };
    } else {
      const video = row.mainVideo || "x.mkv";
      const [folder, ...rest] = libraryRelative(format, path.join(row.path, video), match).split("/");
      expected = { folder, file: row.mainVideo ? rest.join("/") : null };
    }
  } catch (error) {
    return { pathIssues: issues, expected: null, pathNote: error.message };
  }
  if (row.folder !== expected.folder) issues.push(`Folder should be “${expected.folder}”`);
  if (expected.file && expected.file !== row.mainVideo) issues.push(`File should be “${expected.file}”`);
  return { pathIssues: issues, expected };
}

/* ---------- Review: the details info.yaml keeps ---------- */

const orNull = value => (value == null || value === "" ? null : value);

/**
 * Everything info.yaml records about a match, from TheMovieDB's details. `rating`
 * is the first US rating, `ratings` all of them; kid_friendly applies the kids
 * rating settings to all of them (the same rule that picks the kids library).
 * name and year are at the top (the title as the library knows it) and in
 * the_movie_db (what TheMovieDB says).
 */
function infoFields(match, kind, settings, { hadType = false, kidFriendly = null } = {}) {
  const tv = kind === "tv";
  const values = {
    name: match.name,
    year: match.year ?? null,
    rating: orNull(match.certification),
    ratings: match.certifications || [],
    genres: match.genres || [],
    imdb_id: orNull(match.imdb),
    // Set by hand: kept. Otherwise worked out from the ratings with the library settings.
    kid_friendly: isManualKids(kidFriendly)
      ? kidFriendly
      : kidFriendlyValue(tv ? isKidsShow(match, settings.kidsTvRatings) : isKidsMovie(match, settings.kidsMovieRatings)),
    the_movie_db: {
      id: match.id,
      name: match.name,
      year: match.year ?? null,
      runtime: match.runtime ?? null,
      release_date: orNull(match.released),
      original_title: orNull(match.originalTitle),
      original_language: orNull(match.language),
      ...(tv ? {} : { collection: orNull(match.collection) }),
      [tv ? "created_by" : "directors"]: match.directors || [],
      cast: match.cast || [],
      ...(tv ? { tvdb_id: match.tvdb ?? null } : {}),
      overview: orNull(match.overview)
    }
  };
  // Only TV matches are marked; a movie match clears an earlier "type: tv".
  if (tv || hadType) values.type = kind;
  return values;
}

/**
 * What the main video file itself is, read with ffprobe: `probe` is fileInfo()'s
 * result. Written in the file section, so a wrong match shows up as a runtime that
 * doesn't fit, and copies can be compared by quality. A `broken` file is marked
 * unreadable; `info` is what info.yaml says now, so a mark that no longer holds is undone.
 */
async function fileFields(folderPath, videoPath, probe, { broken = false, info = null } = {}) {
  if (broken) {
    const size = (await fs.stat(videoPath).catch(() => null))?.size ?? null;
    // Anything known about an earlier file in its place isn't true of this one.
    const unknown = Object.fromEntries(Object.keys(info?.file || {}).map(key => [key, null]));
    return { file: { ...unknown, name: path.relative(folderPath, videoPath), size, unreadable: true } };
  }
  if (!probe || !Object.keys(probe).length) return {};
  const size = (await fs.stat(videoPath).catch(() => null))?.size;
  const subtitles = [...new Set([...(probe.subtitleLanguages || []), ...(await externalSubtitleLanguages(folderPath))])];
  return {
    file: {
      name: path.relative(folderPath, videoPath),
      size: size ?? null,
      runtime: probe.minutes ?? null,
      resolution: qualityLabel(probe) || "unknown",
      dimensions: probe.width && probe.height ? `${probe.width}x${probe.height}` : null,
      video_codec: probe.vcodec || "unknown",
      audio_codec: probe.acodec || "unknown",
      audio_channels: probe.channels ?? null,
      audio_languages: probe.audioLanguages || [],
      subtitle_languages: subtitles,
      ...(info?.file && "unreadable" in info.file ? { unreadable: false } : {})
    }
  };
}

/** The TV library show folders that hold these files. */
function showFoldersOf(files) {
  const settings = getReviewSettings();
  const roots = REVIEW_LOCATIONS.filter(l => l.kind === "tv" && settings[l.dirKey]).map(l => path.resolve(settings[l.dirKey]));
  const folders = new Set();
  for (const file of files) {
    for (const root of roots) {
      const [show, ...rest] = path.relative(root, path.resolve(file)).split(path.sep);
      if (show && show !== ".." && rest.length) folders.add(path.join(root, show));
    }
  }
  return [...folders];
}

/** Scan a show's files for its lowest quality one. Never throws: whatever brought the files there worked. */
async function rescanShow(folderPath, options) {
  try {
    await updateShowQuality(folderPath, options);
  } catch (error) {
    console.warn(`[review] could not scan the video quality of ${folderPath}: ${error.message}`);
  }
}

/** The largest video in a folder (the movie itself), or null. */
async function mainVideoOf(folderPath) {
  const videos = await listVideoFiles(folderPath, { recursive: true });
  const sized = await Promise.all(videos.map(async v => ({ v, size: (await fs.stat(v).catch(() => null))?.size || 0 })));
  sized.sort((a, b) => b.size - a.size);
  return sized[0]?.v || null;
}

/** Kids by the current settings: from all the US ratings when info.yaml has them, else its one rating. */
function kidsRated(row, settings) {
  const tv = row.kind === "tv";
  const list = tv ? settings.kidsTvRatings : settings.kidsMovieRatings;
  if (row.ratings) return Boolean(row.ratings.length) && (tv ? isKidsShow({ certifications: row.ratings }, list) : isKidsMovie({ certifications: row.ratings }, list));
  return Boolean(row.rating) && list.includes(row.rating);
}

/** Whether a title belongs with the kids: its kid_friendly when set by hand, else from its ratings. */
function effectiveKids(row, settings) {
  return isManualKids(row.kidFriendly) ? kidsOf(row.kidFriendly) : kidsRated(row, settings);
}

/**
 * Where a title in `location` goes when it is (or isn't) for kids: { location, path }
 * of the other library of its kind, or null when it already fits or that library isn't set.
 */
function kidsTarget(row, location, kids, settings) {
  if (!location || location.kind !== row.kind || location.kids === kids) return null;
  const other = REVIEW_LOCATIONS.find(l => l.kind === location.kind && l.kids === kids);
  const dir = settings[other.dirKey];
  return dir ? { location: other, path: path.join(dir, safeName(row.folder)) } : null;
}

/** Whether a TV row's folder can be merged into the folder at `to`: it is there, and is the same show. */
async function sameShowAt(row, to) {
  if (row.kind !== "tv" || !row.tmdbId) return false;
  const there = await readInfoYaml(to).catch(() => null);
  return there?.type === "tv" && Number(there.the_movie_db?.id) === row.tmdbId;
}

/**
 * Write a title's kid_friendly, then move its folder (as it is) to `move.path` when given.
 * A show that is already there gets this folder's files merged into it.
 * Throws when the move can't be made; the new value is written either way.
 */
async function applyKids(row, value, move) {
  if (row.kidFriendlyRaw !== value) await updateInfoYaml(row.path, { kid_friendly: value });
  if (!move) return;
  reanalysis.forget(row.path);
  if (await fs.lstat(move.path).catch(() => null)) {
    if (!(await sameShowAt(row, move.path))) throw new Error(`${move.path} already exists, so it was left where it is`);
    const { done, skipped, removed } = await mergeFolders(row.path, move.path, { isVideo });
    await updateInfoYaml(move.path, { kid_friendly: value });
    await rescanShow(move.path);
    console.log(`[review] kid friendly ${value}: merged ${row.path} into ${move.path} (${done.length} file(s))`);
    if (!removed) throw new Error(`${done.length} file(s) were merged into ${move.path}, the rest stayed: ${skipped.join("; ")}`);
    return;
  }
  await moveFolder(row.path, move.path);
  console.log(`[review] kid friendly ${value}: moved ${row.path} to ${move.path}`);
  // Names that don't work on every OS (a "?" in an episode title, …) are made safe on the way.
  const safe = await sanitizeTree(move.path);
  for (const line of [...safe.renamed, ...safe.skipped]) console.log(`[review] ${move.path}: ${line}`);
  if (safe.renamed.length) await refreshAfterLeaving(move.path, row.kind, move.path);
}

/**
 * Matched titles whose kid_friendly is missing get one worked out from their ratings,
 * and the old true / false values are written as auto_yes / auto_no. Nothing moves.
 */
async function fillKidFriendly(rows, settings) {
  for (const row of rows) {
    if (!row.hasInfo || !row.tmdbId) continue;
    const value = row.kidFriendly ?? kidFriendlyValue(kidsRated(row, settings));
    if (row.kidFriendlyRaw === value) continue;
    try {
      await updateInfoYaml(row.path, { kid_friendly: value }, { careful: true });
      Object.assign(row, { kidFriendly: value, kidFriendlyRaw: value });
    } catch (error) {
      console.warn(`[review] could not write kid_friendly to ${row.path}: ${error.message}`);
    }
  }
}

/** A row with its path checks and what kid_friendly would be worked out as (for the auto option). */
function decorateRow(row, location, settings) {
  const auto = row.tmdbId && (row.ratings || row.rating) ? kidsRated(row, settings) : null;
  return { ...row, ...(location ? checkPath(row, location, settings) : {}), kidsAuto: auto };
}

/**
 * What new library settings do to the automatic kid_friendly values: every matched title
 * whose auto_* value (or old true/false, or missing one) is not what the new kids
 * ratings give. `changed` is false for values only written anew (an old true/false):
 * only real changes move a folder.
 */
async function kidsChanges(settings) {
  const changes = [];
  for (const location of REVIEW_LOCATIONS) {
    const dir = settings[location.dirKey];
    if (!dir) continue;
    const library = await reviewLibrary(dir, { sizes: false }).catch(() => null);
    for (const row of library?.movies || []) {
      if (!row.hasInfo || !row.tmdbId || isManualKids(row.kidFriendly)) continue;
      const to = kidFriendlyValue(kidsRated(row, settings));
      if (to === row.kidFriendlyRaw) continue;
      const changed = row.kidFriendly != null && row.kidFriendly !== to;
      changes.push({ location, row, to, changed, move: changed ? kidsTarget(row, location, kidsOf(to), settings) : null });
    }
  }
  return changes;
}

/* ---------- Review: fix a match in place ---------- */

/** One copy of a title, to compare with another: its main video's size, runtime and quality. */
async function describeCopy(folderPath) {
  const videos = await listVideoFiles(folderPath, { recursive: true });
  const sized = await Promise.all(videos.map(async v => ({ v, size: (await fs.stat(v).catch(() => null))?.size || 0 })));
  sized.sort((a, b) => b.size - a.size);
  const main = sized[0];
  const contents = await folderContents(folderPath).catch(() => ({ files: 0, bytes: 0 }));
  const info = await readInfoYaml(folderPath).catch(() => null);
  let video = null;
  if (main) {
    const probe = await fileInfo(main.v);
    video = { name: path.relative(folderPath, main.v) || path.basename(main.v), path: main.v, size: main.size, ...probe, quality: qualityLabel(probe) };
  }
  return {
    path: folderPath,
    files: contents.files,
    bytes: contents.bytes,
    videos: videos.length,
    video,
    info: info && {
      name: info.name || null,
      year: info.year || null,
      tmdbId: Number(info.the_movie_db?.id) || null,
      status: reviewStatus(info)
    }
  };
}

/** The library folder a match belongs in: the kids one when it has a kids rating (and one is set). */
function reviewDestination(kind, match, settings, kidFriendly = null) {
  const tv = kind === "tv";
  const main = tv ? settings.tvDir : settings.moviesDir;
  const kidsDir = tv ? settings.kidsTvDir : settings.kidsMoviesDir;
  if (!main) throw new Error(`Set the ${tv ? "TV Shows" : "Movies"} folder in the Library settings first`);
  // A kid friendly status set by hand wins over the ratings.
  const kids = Boolean(kidsDir) && (isManualKids(kidFriendly)
    ? kidsOf(kidFriendly)
    : tv ? isKidsShow(match, settings.kidsTvRatings) : isKidsMovie(match, settings.kidsMovieRatings));
  return { root: kids ? kidsDir : main, kids };
}

/**
 * Where a folder and its files go for a new match: { from, to, root, kids,
 * files: [{ from, to }], notes }. Movies: the main (largest) video and its
 * subtitles are renamed. TV: every episode that can be named, with its subtitles;
 * the rest stay where they are inside the show folder. `loose`: folderPath is a
 * video file directly in the library; only its own subtitles go along.
 * `copies`: the videos directly in a movie's folder when there are several, by relative path, the
 * largest first. `keepVideo` is the one to name after the movie instead of the largest.
 */
async function planFix({ folderPath, kind, match, language, signal, season = null, kidFriendly = null, loose = false, keepVideo = null }) {
  const settings = getReviewSettings();
  const { root, kids } = reviewDestination(kind, match, settings, kidFriendly);
  const tv = kind === "tv";
  const format = tv ? settings.tvFormat : settings.movieFormat;
  const needsMedia = MEDIA_BINDINGS.test(format);
  const videos = await listVideoFiles(folderPath, { recursive: true, signal });
  const base = loose ? path.dirname(folderPath) : folderPath; // what the files' names are relative to
  const notes = [];
  const renames = []; // { from, inner, season }: inner is the path inside the new title folder
  const seasonCounts = new Map(); // TV: season -> episodes (video files) planned in it
  const episodes = []; // TV: the episodes planned, [{ season, episodes }]
  let folderName = null;
  let copies = [];

  const place = (rel, file) => {
    const [first, ...rest] = rel.split("/");
    if (folderName && first !== folderName) {
      notes.push(`${path.relative(base, file)}: the naming convention gives another folder (${first}); left as it is`);
      return null;
    }
    folderName = first;
    return rest.join("/");
  };
  const addWithSubtitles = async (video, inner, owned, season = null) => {
    renames.push({ from: video, inner, season });
    const subtitles = await findSubtitles(video, path.join(base, inner), { owned: owned && !loose });
    for (const sub of subtitles) renames.push({ from: sub.from, inner: path.relative(base, sub.to), season });
  };

  if (!tv) {
    const sized = await Promise.all(videos.map(async v => ({ v, size: (await fs.stat(v).catch(() => null))?.size || 0 })));
    sized.sort((a, b) => b.size - a.size);
    const direct = sized.map(s => s.v).filter(v => path.dirname(v) === base);
    if (!loose && direct.length > 1) copies = direct.map(v => path.relative(base, v));
    if (keepVideo && !copies.includes(keepVideo)) throw new Error(`${keepVideo} is no longer one of several videos in the folder. Try again.`);
    const main = keepVideo ? path.join(base, keepVideo) : sized[0]?.v;
    if (main) {
      const file = needsMedia ? await fileInfo(main).catch(() => ({})) : {};
      const inner = place(libraryRelative(format, main, match, file), main);
      if (inner) await addWithSubtitles(main, inner, videos.length === 1);
      if (!copies.length && sized.length > 1) notes.push(`${sized.length - 1} other video file(s) left with their current names`);
    } else {
      notes.push("No video file in the folder");
    }
  } else {
    const seasons = new Map();
    // Season of each file: from its name or its folder's. Files with only an episode number
    // take the season of most of their neighbours, else the one the folder's own name gives
    // ("Show.S02.COMPLETE.720p" → 2). A season picked by hand overrides them all.
    const parsedEpisodes = parseFolderEpisodes(videos);
    const topSeason = seasonOfFolderName(path.basename(folderPath));
    for (const video of videos) {
      const episode = parsedEpisodes.get(video) || (topSeason != null ? parseEpisode(video, { season: topSeason }) : null);
      const entry = { path: video, episode, forceSeason: season };
      const result = await episodeForPlan(match, entry, language, signal, seasons);
      if (result.skip) {
        notes.push(`${path.relative(base, video)}: ${result.skip}; left as it is`);
        continue;
      }
      const file = needsMedia ? await fileInfo(video).catch(() => ({})) : {};
      const inner = place(libraryRelative(format, video, match, file, result.episode), video);
      if (inner) {
        await addWithSubtitles(video, inner, false, result.episode.season);
        episodes.push(result.episode);
        seasonCounts.set(result.episode.season, (seasonCounts.get(result.episode.season) || 0) + 1);
      }
    }
  }

  // No file could be named: the folder still gets the title's name.
  if (!folderName) {
    const episode = tv ? { season: 1, episodes: [1], titles: [] } : null;
    folderName = libraryRelative(format, path.join(folderPath, "x.mkv"), match, {}, episode).split("/")[0];
  }

  const to = path.join(root, folderName);
  const files = [];
  const all = []; // every file with its new path, also those already named (a merge moves them too)
  const targets = new Set();
  for (const { from, inner, season: s } of renames) {
    const target = path.join(to, inner);
    if (targets.has(target)) {
      notes.push(`${path.relative(base, from)}: another file gets the same name; left as it is`);
      continue;
    }
    targets.add(target);
    all.push({ from, to: target, season: s });
    if (path.relative(base, from) !== inner) files.push({ from, to: target }); // else already named
  }
  const seasonList = [...seasonCounts].sort((a, b) => a[0] - b[0]).map(([s, episodes]) => ({ season: s, episodes }));
  return { from: folderPath, base, to, root, kids, folder: folderName, files, all, copies, seasons: seasonList, episodes, notes };
}

/**
 * TV: how a folder merges into the show folder already at plan.to. Returns
 * { existingSeasons: [{ season, episodes }], overlap: [seasons in both],
 *   existingFolders: { season: [folders it is in, relative to the show folder] } }.
 * A single `loose` episode joins the season already there (no overlap); throws when the
 * show has that very episode, as choosing a copy would replace the whole season.
 */
async function planMerge(plan, { loose = false } = {}) {
  const parsed = parseFolderEpisodes(await listVideoFiles(plan.to, { recursive: true }));
  const counts = new Map();
  const folders = {};
  for (const [file, episode] of parsed) {
    if (!episode) continue;
    const same = loose && plan.episodes.some(p => p.season === episode.season && p.episodes.some(n => episode.episodes.includes(n)));
    if (same) throw new Error(`That episode is already in ${plan.to}, as ${path.relative(plan.to, file)}. Delete the copy you don't want first.`);
    counts.set(episode.season, (counts.get(episode.season) || 0) + 1);
    (folders[episode.season] ||= new Set()).add(path.relative(plan.to, path.dirname(file)));
  }
  return {
    existingSeasons: [...counts].sort((a, b) => a[0] - b[0]).map(([season, episodes]) => ({ season, episodes })),
    overlap: loose ? [] : plan.seasons.map(s => s.season).filter(s => counts.has(s)),
    existingFolders: Object.fromEntries(Object.entries(folders).map(([k, v]) => [k, [...v].sort()]))
  };
}

const seasonWord = list => (list.length === 1 ? `season ${list[0]}` : `seasons ${list.join(", ")}`);

/**
 * Set the other videos of a movie's folder aside before its plan is carried out, so that the one to
 * keep can take their name: { remove, restore }. Either works before and after the folder moved.
 */
async function setCopiesAside(plan, keepVideo) {
  const suffix = `.replaced-${Date.now()}`;
  const aside = [];
  const each = async (names, task) => {
    const folder = (await fs.lstat(plan.from).catch(() => null)) ? plan.from : plan.to;
    for (const name of names) await task(path.join(folder, name));
  };
  const restore = () => each(aside, async file => {
    if (await fs.lstat(file).catch(() => null)) console.warn(`[review] ${file} is taken: left ${file}${suffix} where it is`);
    else await fs.rename(file + suffix, file).catch(error => console.warn(`[review] could not put ${file} back: ${error.message}`));
  });
  try {
    await each(plan.copies.filter(name => name !== keepVideo), async file => {
      await fs.rename(file, file + suffix);
      aside.push(path.relative(plan.from, file));
    });
  } catch (error) {
    await restore();
    throw error;
  }
  const remove = async () => {
    await each(aside, file => fs.rm(file + suffix));
    console.log(`[review] kept ${keepVideo} in ${plan.to}; deleted ${aside.join(", ")}`);
    return aside;
  };
  return { remove, restore };
}

/**
 * Confirm a picked match: move and rename the folder to where the match belongs
 * (movies or TV, adults or kids, by kind and rating), then
 * record it in the folder's info.yaml (matching: complete, manual). With dryRun, only
 * says what would happen. A movie folder with several videos ("videos" in the dry run) needs
 * `keepVideo`: the one to keep, the others being deleted, or "all". With `others: "separate"` the
 * others are different movies: each gets its own folder in the same library, to be matched there.
 *
 * With `file`, a video file in the folder, only that file is matched: it moves out, with the subtitles
 * named after it, and the folder keeps its match ("source" in the answer is what became of it). When it
 * is the only video there, the folder goes along as usual. A movie that turns out to be the one the
 * folder is for is "ownFolder" in the dry run: that is a match for the folder.
 */
app.post("/api/review/match", changesFiles("Matching a title", async (req, res) => {
  forgetReanalysis(req, res);
  const controller = new AbortController();
  let wrapped = null; // a loose file being matched: the folder made for it
  // The response's "close" (not the request's: that fires once the body is read) means the browser went away.
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  try {
    const target = await reviewTarget(req.body || {}, { allowLoose: true });
    const inTitle = req.body.file && !target.loose ? await videoInTitle(target.folderPath, req.body.file) : null;
    const file = inTitle?.only ? null : inTitle; // matched on its own, like a loose file
    const loose = target.loose || Boolean(file);
    const source = file?.path ?? target.folderPath; // what is being matched
    let folderPath = source;
    const kind = req.body.kind === "tv" ? "tv" : "movie";
    const id = Number(req.body.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid TheMovieDB id");
    if (!tmdb.configured) throw new Error("No TheMovieDB API key (TMDB_API_KEY).");
    if (activeJob?.kind === "execution") throw new Error("A rename is being executed. Wait for it to finish.");

    const language = languageCode(req.body.language);
    const match = kind === "tv"
      ? await tmdb.tvShow(id, { language, signal: controller.signal })
      : await tmdb.movie(id, { language, signal: controller.signal });
    // TV: the season every episode goes in, picked by hand (null: from the names).
    const season = kind === "tv" && req.body.season != null && req.body.season !== "" ? Number(req.body.season) : null;
    if (season != null && !(Number.isInteger(season) && season >= 0 && season <= 999)) throw new Error("Invalid season");
    // A kid friendly status set by hand stays with its title; a new match starts from its ratings.
    const current = await readInfoYaml(folderPath).catch(() => null);
    // The confirmation's Kids picker: "yes" / "no" set it by hand, "auto" hands it back to the ratings.
    const kidsChoice = ["yes", "no", "auto"].includes(req.body.kids) ? req.body.kids : null;
    const handKids = kidsChoice
      ? (kidsChoice === "auto" ? null : kidFriendlyValue(kidsChoice === "yes", true))
      : Number(current?.the_movie_db?.id) === id && isManualKids(parseKidFriendly(current?.kid_friendly))
        ? parseKidFriendly(current.kid_friendly) : null;
    const kidsAuto = kind === "tv" ? isKidsShow(match, getReviewSettings().kidsTvRatings) : isKidsMovie(match, getReviewSettings().kidsMovieRatings);
    // An episode whose name has no season has that of its folder, which it is about to leave.
    const folderSeason = file && kind === "tv"
      ? parseFolderEpisodes(await listVideoFiles(target.folderPath, { recursive: true })).get(file.path)?.season ?? seasonOfFolderName(target.folder)
      : null;
    if (loose && !req.body.dryRun) {
      wrapped = await wrapLooseFile(folderPath);
      folderPath = wrapped.folder;
    }
    const keepVideo = kind === "movie" && req.body.keepVideo ? String(req.body.keepVideo) : null;
    const separate = kind === "movie" && req.body.others === "separate";
    if (separate && (!keepVideo || keepVideo === "all")) throw new Error("Choose which video file is this movie");
    const plan = await planFix({
      folderPath, kind, match, language, signal: controller.signal, season: season ?? folderSeason, kidFriendly: handKids, loose: loose && !wrapped,
      keepVideo: keepVideo === "all" ? null : keepVideo
    });
    // Its own folder can't be replaced by, or merged with, a file that is in it.
    if (file && (plan.to === target.folderPath || ((await fs.lstat(plan.to).catch(() => null)) && !(await folderClash(target.folderPath, plan.to))))) {
      if (req.body.dryRun && kind === "movie" && !file.sub.includes("/")) return res.json({ dryRun: true, ownFolder: true });
      throw new Error(`${file.sub} is already in the folder of ${match.name}. Use Rematch or Fix path on the title itself to rename what is in it.`);
    }
    const summary = {
      file: file?.sub ?? null,
      seasons: kind === "tv" ? plan.seasons : undefined,
      season,
      match: { kind, id: match.id, name: match.name, year: match.year ?? null, rating: match.certification || null, seasons: match.seasons ?? null, facts: choiceOf(match) },
      from: source,
      loose,
      to: plan.to,
      kids: plan.kids,
      kidFriendly: handKids ?? kidFriendlyValue(kidsAuto), // what info.yaml gets
      kidsAuto, // what the ratings give
      files: plan.files.map(f => ({ from: path.relative(plan.base, f.from), to: path.relative(plan.to, f.to) })),
      notes: plan.notes
    };
    const clash = await folderClash(plan.from, plan.to);
    // TV: a folder of one (or a few) seasons going where the show already is gets merged into it,
    // so the seasons already there stay. Only a season that is in both is a clash.
    const merge = clash && kind === "tv" ? await planMerge(plan, { loose }) : null;
    if (merge) {
      // Merging moves every file, also those already named right.
      summary.files = plan.all.map(f => ({ from: path.relative(plan.base, f.from), to: path.relative(plan.to, f.to) }));
      summary.merge = {
        existingSeasons: merge.existingSeasons,
        overlap: merge.overlap,
        ...(await mergeLeftovers(plan, { isVideo }))
      };
      // A loose file that can't be named still moves.
      if (loose && !wrapped && !plan.all.length) summary.merge.videosLeft = [path.basename(source)];
    }
    if (req.body.dryRun) {
      if (clash && (!merge || merge.overlap.length)) {
        // A one-season clash compares that season's folder only, not the whole show.
        const seasonFolder = merge?.overlap.length === 1 && merge.existingFolders[merge.overlap[0]]?.length === 1
          ? merge.existingFolders[merge.overlap[0]][0] : "";
        const [incoming, existing] = await Promise.all([describeCopy(plan.from), describeCopy(path.join(plan.to, seasonFolder))]);
        summary.conflict = { incoming, existing, seasons: merge?.overlap };
      }
      if (plan.copies.length) {
        summary.videos = await Promise.all(plan.copies.map(async name => {
          const file = path.join(plan.from, name);
          const probe = await fileInfo(file).catch(() => ({}));
          return { name, size: (await fs.stat(file).catch(() => null))?.size || 0, ...probe, quality: qualityLabel(probe) };
        }));
      }
      return res.json({ dryRun: true, ...summary });
    }

    const settings = getReviewSettings();
    /** The title the file was in, once the file has left it. */
    const sourceRow = async () => {
      if (!file) return undefined;
      const library = REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === target.dir);
      const was = await readInfoYaml(target.folderPath).catch(() => null);
      await refreshAfterLeaving(target.folderPath, was?.type === "tv" || (!was?.the_movie_db?.id && library?.kind === "tv") ? "tv" : "movie", path.dirname(file.path));
      return decorateRow(await reviewFolder(target.dir, target.folder), library, settings);
    };
    if (merge) {
      let skipSeasons = [];
      const aside = []; // [season folder, where it was set aside]
      if (merge.overlap.length) {
        if (req.body.keep === "existing") {
          skipSeasons = merge.overlap; // those files are deleted with the folder being merged
        } else if (req.body.keep === "incoming") {
          // Set the show's copy of those seasons aside; it is deleted once the merge worked.
          for (const s of merge.overlap) {
            if ((merge.existingFolders[s] || []).includes("")) {
              throw new Error(`Can't replace ${seasonWord([s])} on its own: its episodes sit directly in ${plan.to}, not in a season folder`);
            }
          }
          const stamp = Date.now();
          try {
            for (const dir of new Set(merge.overlap.flatMap(s => merge.existingFolders[s]).map(rel => path.join(plan.to, rel)))) {
              const tmp = `${dir}.replaced-${stamp}`;
              await fs.rename(dir, tmp);
              aside.push([dir, tmp]);
            }
          } catch (error) {
            for (const [dir, tmp] of aside) await fs.rename(tmp, dir).catch(() => {});
            throw error;
          }
        } else {
          return res.status(409).json({ error: `${match.name} already has ${seasonWord(merge.overlap)} in ${plan.to}. Choose which copy to keep.` });
        }
      }

      let result;
      try {
        result = await mergeInto(plan, { skipSeasons, isVideo });
      } catch (error) {
        for (const [dir, tmp] of aside) await fs.rename(tmp, dir).catch(() => {});
        throw error;
      }
      // Some files couldn't move: the old copy stays too, so nothing is lost.
      const keptAside = result.skipped.length ? aside.map(([, tmp]) => tmp) : [];
      if (!result.skipped.length) for (const [, tmp] of aside) await fs.rm(tmp, { recursive: true });
      console.log(`[review] merged ${plan.from} into ${plan.to} (${result.done.length} file(s))`);

      // The show's info.yaml gets the match, unless it is for another title.
      const there = await readInfoYaml(plan.to).catch(() => null);
      const thereId = Number(there?.the_movie_db?.id) || null;
      if (!thereId || thereId === match.id) {
        const thereKids = thereId === match.id && isManualKids(parseKidFriendly(there?.kid_friendly)) ? parseKidFriendly(there.kid_friendly) : null;
        const values = infoFields(match, kind, settings, { hadType: Boolean(there?.type), kidFriendly: kidsChoice ? handKids : thereKids ?? handKids });
        // A confirmed show stays confirmed; "Fix path" keeps whatever it was.
        const status = reviewStatus(there);
        const keep = thereId === match.id && (status === "confirmed" || (Boolean(req.body.keepMatching) && status !== "not_categorised"));
        if (!keep) values.matching = matchingFor("confirmed");
        await updateInfoYaml(plan.to, values, { removeComments: keep ? null : /^#\s*REVIEW:/i });
      }
      await rescanShow(plan.to);
      const location = REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === plan.root);
      const row = await reviewFolder(plan.root, plan.folder);
      return res.json({
        ...summary,
        merged: true,
        moved: true,
        renamed: result.done,
        movedAsIs: result.asIs,
        skipped: result.skipped,
        removedFolder: result.removed ? source : null,
        source: await sourceRow(),
        replacedSeasons: aside.length ? merge.overlap : [],
        keptSeasons: skipSeasons,
        keptAside,
        location: location?.key || null,
        row: location ? { ...row, ...checkPath(row, location, settings) } : row
      });
    }
    const locationOf = root => REVIEW_LOCATIONS.find(l => settings[l.dirKey] && path.resolve(settings[l.dirKey]) === root);
    let replaced = null;
    let split = null; // the other movies that were in the folder, each in its own now
    const splitOthers = () => splitVideos(plan.from, plan.copies.filter(name => name !== keepVideo), { reserved: [plan.from, plan.to] });
    const separatedRows = async () => {
      if (!split) return [];
      const library = locationOf(path.dirname(plan.from));
      console.log(`[review] gave the other movies in ${plan.from} their own folders: ${split.folders.join(", ")}`);
      return Promise.all(split.folders.map(async dir => ({
        location: library?.key || null,
        row: decorateRow(await reviewFolder(path.dirname(dir), path.basename(dir)), library, settings)
      })));
    };
    if (plan.copies.length && !keepVideo && !(clash && req.body.keep === "existing")) {
      return res.status(409).json({ error: `${plan.from} has ${plan.copies.length} video files. Choose which one to keep.` });
    }
    if (clash) {
      if (req.body.keep === "existing") {
        // The copy already there stays: remove this one, and record the match there if it agrees.
        if (!locationOf(target.dir)) throw new Error("Only folders in the configured libraries can be deleted");
        if (separate) split = await splitOthers(); // only this movie's copy is deleted
        await fs.rm(plan.from, { recursive: true });
        console.log(`[review] deleted ${plan.from} (kept ${plan.to})`);
        const there = await readInfoYaml(plan.to).catch(() => null);
        const thereId = Number(there?.the_movie_db?.id) || null;
        if (!thereId || thereId === match.id) {
          const thereKids = thereId === match.id && isManualKids(parseKidFriendly(there?.kid_friendly)) ? parseKidFriendly(there.kid_friendly) : null;
          const values = infoFields(match, kind, settings, { hadType: Boolean(there?.type), kidFriendly: kidsChoice ? handKids : thereKids ?? handKids });
          values.matching = matchingFor("confirmed");
          await updateInfoYaml(plan.to, values, { removeComments: /^#\s*REVIEW:/i });
        }
        if (kind === "tv") await rescanShow(plan.to);
        const location = locationOf(plan.root);
        const row = await reviewFolder(plan.root, plan.folder);
        return res.json({
          ...summary,
          kept: "existing",
          deleted: source,
          source: await sourceRow(),
          separated: await separatedRows(),
          location: location?.key || null,
          row: location ? { ...row, ...checkPath(row, location, settings) } : row
        });
      }
      if (req.body.keep !== "incoming") {
        return res.status(409).json({ error: `${plan.to} already exists. Choose which copy to keep.` });
      }
      // This copy replaces the one there: set that aside, and only delete it once the move worked.
      replaced = `${plan.to}.replaced-${Date.now()}`;
      await fs.rename(plan.to, replaced);
    }

    let result;
    let copies = null;
    let deletedVideos = [];
    try {
      if (separate) split = await splitOthers();
      else if (keepVideo && keepVideo !== "all") copies = await setCopiesAside(plan, keepVideo);
      result = await applyFix(plan);
    } catch (error) {
      await copies?.restore();
      // Once the folder has moved, the others are fine where they are.
      if (await fs.lstat(plan.from).catch(() => null)) await split?.restore();
      if (replaced) await fs.rename(replaced, plan.to).catch(() => {});
      throw error;
    }
    if (replaced) {
      await fs.rm(replaced, { recursive: true });
      console.log(`[review] replaced ${plan.to} with ${plan.from}`);
    }
    if (copies) {
      // Only once the one to keep is there for certain, under its new name or (when that was taken) its old one.
      const names = [plan.all.find(f => f.from === path.join(plan.from, keepVideo))?.to, path.join(plan.to, keepVideo)].filter(Boolean);
      const there = await Promise.all(names.map(f => fs.stat(f).then(s => s.size > 0, () => false)));
      if (there.some(Boolean)) deletedVideos = await copies.remove();
      else {
        await copies.restore();
        result.skipped.push(`${keepVideo} could not be found after the move, so the other video files were kept`);
      }
    }
    const info = await readInfoYaml(plan.to).catch(() => null);
    const values = infoFields(match, kind, getReviewSettings(), { hadType: Boolean(info?.type), kidFriendly: handKids });
    if (kind === "movie") {
      const main = await mainVideoOf(plan.to);
      if (main) {
        const { info: probe, broken } = await probeFile(main);
        Object.assign(values, await fileFields(plan.to, main, probe, { broken, info }));
      }
    }
    // "Fix path" moves a title for the match it already has: how that was matched stays as it was.
    const keep = Boolean(req.body.keepMatching) && reviewStatus(info) !== "not_categorised" && Number(info.the_movie_db?.id) === match.id;
    if (!keep) {
      values.matching = matchingFor("confirmed");
      // The "match NN%" shown for the picked film (searches by hand may have none).
      const percent = matchPercent(req.body.score);
      if (percent != null) values.matching.auto_match_confidence = percent;
    }
    // A "# REVIEW: probably the wrong match" note no longer applies once a match is confirmed.
    await updateInfoYaml(plan.to, values, { removeComments: keep ? null : /^#\s*REVIEW:/i });
    if (kind === "tv") await rescanShow(plan.to);
    // What was noted about the subtitles may be about one of the others.
    if (separate) {
      const main = await mainVideoOf(plan.to);
      if (main) await recordEnglish(main, { alone: true });
    }

    const location = REVIEW_LOCATIONS.find(l => getReviewSettings()[l.dirKey] === plan.root);
    res.json({
      ...summary,
      moved: result.moved,
      renamed: result.done,
      skipped: result.skipped,
      replaced: Boolean(replaced),
      deletedVideos,
      separated: await separatedRows(),
      source: await sourceRow(),
      location: location?.key || null,
      row: await (async () => {
        const row = await reviewFolder(plan.root, plan.folder);
        return location ? { ...row, ...checkPath(row, location, getReviewSettings()) } : row;
      })()
    });
  } catch (error) {
    if (!controller.signal.aborted) res.status(400).json({ error: error.message });
  } finally {
    await wrapped?.restore().catch(error => console.warn(`[review] ${error.message}`));
  }
}));

/* ---------- Plan: view, execute, export ---------- */

app.get("/api/plan", (req, res) => {
  res.json(planStore.data);
});

app.get("/api/plan/script", (req, res) => {
  const plan = planStore.data;
  if (!plan) {
    return res.status(404).json({ error: "No plan yet. Run a preview first." });
  }
  res.setHeader("Content-Disposition", "attachment; filename=filebot-plan.sh");
  res.type("text/plain").send(planToScript(plan));
});

app.post("/api/execute", changesFiles("A rename", async (req, res) => {
  const plan = planStore.data;

  if (!plan) {
    return res.status(400).json({ error: "No plan yet. Run a preview first." });
  }
  if (plan.executedAt) {
    return res.status(400).json({ error: "This plan was already executed. Run a new preview." });
  }

  const controller = claimJob(res, "execution");
  if (!controller) return;

  const { signal } = controller;
  const stream = openStream(res, controller);
  const { action, conflict } = plan.config;
  const changed = { to: [], from: [] }; // the videos' new paths, and the ones they were moved away from
  const totals = { done: 0, skipped: 0, failed: 0, extras: { done: 0, skipped: 0, failed: 0 } };

  try {
    stream.send("stage", { name: "execute", total: plan.items.length, action, conflict });

    for (const [index, item] of plan.items.entries()) {
      if (signal.aborted) break;

      let result;
      let error;
      let extras;
      try {
        ({ result, extras } = await applyItem(item, action, conflict, { input: plan.config.input }));
      } catch (err) {
        result = "failed";
        error = err.message;
      }

      totals[result] += 1;
      if (result === "done") {
        changed.to.push(item.to);
        if (action === "move") changed.from.push(item.from);
      }
      if (extras) {
        totals.extras.done += extras.done;
        totals.extras.skipped += extras.skipped;
        totals.extras.failed += extras.failed;
      }
      stream.send("item", { index, total: plan.items.length, ...item, result, error, extras });

      if (result === "failed" && conflict === "fail") break;
    }

    plan.executedAt = new Date().toISOString();
    plan.results = { ...totals, cancelled: signal.aborted };
    await planStore.save();

    // Shows that got new episodes (or lost some): is their lowest quality file another one now?
    // Also after a cancel, for the files already in place.
    if (isTv(plan.config.database)) {
      const shows = showFoldersOf(changed.to);
      const left = showFoldersOf(changed.from).filter(f => !shows.includes(f));
      for (const folder of shows) {
        stream.send("log", { text: `Scanning the video quality of ${path.basename(folder)}…\n` });
        await rescanShow(folder);
      }
      for (const folder of left) await rescanShow(folder, { onlyKnown: true });
    }

    stream.send("done", { status: "executed", ...plan.results });
  } catch (error) {
    stream.send("error", { message: error.message });
  } finally {
    activeJob = null;
    stream.end();
  }
}, { long: true }));

/* ---------- The daemon: background jobs ---------- */

const queue = await new JobQueue(path.join(DATA_DIR, "queue.json")).load();
const limits = new Limits(queue);
const daemon = new Daemon({ queue, limits });
const openSubtitles = new OpenSubtitles({
  key: process.env.OPENSUBTITLES_API_KEY,
  username: process.env.OPENSUBTITLES_USERNAME,
  password: process.env.OPENSUBTITLES_PASSWORD,
  userAgent: process.env.OPENSUBTITLES_USER_AGENT,
  base: process.env.OPENSUBTITLES_URL // for tests
});
limits.forgetIfChanged(PROVIDER, openSubtitles.setup);
const fetchJobs = subtitleFetch({ queue, limits, locks, client: openSubtitles, dir: path.join(DATA_DIR, "subtitles") });
daemon.register(fetchJobs);
const syncJobs = subtitleSync({ queue, locks, dir: path.join(DATA_DIR, "subtitles") });
daemon.register(syncJobs);
const scanJobs = subtitleScan({
  queue,
  syncStatus: syncJobs.statusOf,
  locks,
  cacheFile: path.join(DATA_DIR, "subtitle-tracks.json"),
  libraries: () => {
    const settings = getReviewSettings();
    return REVIEW_LOCATIONS.filter(l => settings[l.dirKey]).map(l => ({ label: l.label, dir: settings[l.dirKey] }));
  }
});
daemon.register(scanJobs);

// A development server next to the real one would run the same queue twice: off there unless asked for.
const DAEMON = process.env.DAEMON ? !/^(0|off|no|false)$/i.test(process.env.DAEMON) : !DEV;

// Works without the daemon too, but then isn't saved, for the same reason: it is over when the server stops.
const reanalysis = await new Reanalysis({
  file: path.join(DATA_DIR, "reanalysis.json"), keep: DAEMON, titlesOf: reanalysisTitles, analyse: reanalyseTitle
}).load();
app.use("/api/daemon", createDaemonRouter({ daemon, queue, locks, limits, client: openSubtitles, fetchJobs, syncJobs, scanJobs, reanalysis }));

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await Promise.all([
      daemon.stop().catch(error => console.error(`[daemon] ${error.message}`)),
      reanalysis.shutdown()
    ]);
    process.exit(0);
  });
}

app.listen(PORT, () => {
  console.log(`FileBot Web UI listening on http://localhost:${PORT}`);
  if (!tmdb.configured) console.log("Warning: TMDB_API_KEY is not set; previews will fail until it is.");
  if (DEV) console.log("Dev mode: watching server.js and public/ for changes");
  console.log(`Backup: ${BACKUP_SOURCE_BASE} <-> USB drives under ${BACKUP_MOUNT_BASE}`);
  // Only now that the port is ours: a second copy of the server never gets here.
  if (DAEMON) daemon.start();
  reanalysis.resume();
  console.log(`Daemon: ${DAEMON ? "on" : "off"}${openSubtitles.configured ? "" : " (no OPENSUBTITLES_API_KEY: subtitles can't be downloaded)"}`);
});
