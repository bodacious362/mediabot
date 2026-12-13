// Client for the OpenSubtitles.com REST API.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { LimitError } from "../daemon/limits.js";

export const PROVIDER = "opensubtitles";
const API = "https://api.opensubtitles.com/api/v1";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GAP = 300; // ms between requests (they allow 5 a second)
const MAX_SUBTITLE = 5_000_000; // bytes

/** OpenSubtitles' hash of a video file: its size plus its first and last 64 KB. Null for tiny files. */
export async function movieHash(file) {
  const CHUNK = 65536;
  const handle = await fs.open(file);
  try {
    const { size } = await handle.stat();
    if (size < CHUNK * 2) return null;
    let sum = BigInt(size);
    for (const at of [0, size - CHUNK]) {
      const buffer = Buffer.alloc(CHUNK);
      let got = 0;
      while (got < CHUNK) {
        const { bytesRead } = await handle.read(buffer, got, CHUNK - got, at + got);
        if (!bytesRead) throw new Error("The video file could not be read");
        got += bytesRead;
      }
      for (let i = 0; i < CHUNK; i += 8) sum = BigInt.asUintN(64, sum + buffer.readBigUInt64LE(i));
    }
    return sum.toString(16).padStart(16, "0");
  } finally {
    await handle.close();
  }
}

const words = text => new Set(String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));

/** How much of a release name's words a file's name has, 0–1. */
function releaseMatch(release, names) {
  const of = words(release);
  if (!of.size) return 0;
  const have = new Set(names.flatMap(n => [...words(n)]));
  return [...of].filter(w => have.has(w)).length / of.size;
}

/**
 * `key` may be several API keys, separated by commas: each is used until its daily limit
 * is used up (or it is refused), then the next one.
 */
export class OpenSubtitles {
  #keys; // [{ number, key, base, token, tokenAt, limit, remaining, resetAt }], limit: the LimitError it last gave
  #lastRequest = 0;

  constructor({ key, username, password, userAgent, base } = {}) {
    Object.assign(this, { username, password, fixedBase: base });
    this.userAgent = userAgent || "SubtitleFetcher v1.0";
    const keys = [...new Set(String(key || "").split(",").map(k => k.trim()).filter(Boolean))];
    this.#keys = keys.map((k, i) => ({
      number: i + 1, key: k, base: base || API, token: null, tokenAt: 0, limit: null, remaining: null, resetAt: null
    }));
  }

  get configured() {
    return this.#keys.length > 0;
  }

  /** Changes when the keys or the login do (without giving them away). */
  get setup() {
    const parts = [this.#keys.map(k => k.key).sort(), this.username || "", this.password || ""];
    return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
  }

  #usable() {
    return this.#keys.filter(k => !(k.limit?.until > Date.now()));
  }

  /** When no key can be used now: the LimitError of the first one that can be again, else null. */
  get usedUp() {
    if (!this.#keys.length || this.#usable().length) return null;
    return this.#keys.map(k => k.limit).sort((a, b) => a.until - b.until)[0];
  }

  /** What is left today over all keys: { remaining, more } (more: there are keys it isn't known of yet). */
  #left() {
    const usable = this.#usable();
    const known = usable.filter(k => k.remaining !== null && k.resetAt > Date.now());
    return {
      remaining: known.length || !usable.length ? known.reduce((sum, k) => sum + k.remaining, 0) : null,
      more: known.length < usable.length
    };
  }

  /** Do `task(key)` with the first key that works. */
  async #withKey(task) {
    for (;;) {
      const key = this.#usable()[0];
      if (!key) throw this.usedUp;
      try {
        return await task(key);
      } catch (error) {
        // Too many requests, or the service being down, is the same for every key.
        if (!(error instanceof LimitError) || !["quota", "auth"].includes(error.kind)) throw error;
        key.limit = error;
        if (this.#keys.length > 1) console.warn(`[daemon] OpenSubtitles key ${key.number} of ${this.#keys.length}: ${error.message}`);
      }
    }
  }

  #limit(kind, message, ms) {
    return new LimitError(PROVIDER, message, { kind, until: Date.now() + ms });
  }

  async #request(key, method, url, { body, login = false, signal } = {}) {
    const wait = this.#lastRequest + GAP - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    this.#lastRequest = Date.now();

    let response;
    let data;
    try {
      response = await fetch(`${key.base}${url}`, {
        method,
        headers: {
          "Api-Key": key.key,
          "User-Agent": this.userAgent,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(login && key.token ? { Authorization: `Bearer ${key.token}` } : {})
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])])
      });
      const text = await response.text();
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 200) };
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      throw this.#limit("down", `OpenSubtitles can't be reached: ${error.cause?.message || error.message}`, 10 * MINUTE);
    }
    if (response.ok) return data;

    const { status } = response;
    const message = data?.message || data?.errors?.join?.("; ") || `HTTP ${status}`;
    if (status === 406) {
      const reset = Date.parse(data?.reset_time_utc);
      const ms = Number.isFinite(reset) ? reset - Date.now() : 6 * HOUR;
      throw this.#limit("quota", "The daily download limit is used up", Math.min(Math.max(ms, MINUTE), 48 * HOUR));
    }
    if (status === 429) {
      const seconds = Number(response.headers.get("retry-after")) || 60;
      throw this.#limit("rate", "Too many requests", Math.max(seconds, 10) * 1000);
    }
    if (status === 401 || status === 403) throw Object.assign(this.#limit("auth", `OpenSubtitles refused the key or login: ${message}`, 6 * HOUR), { status });
    if (status >= 500) throw this.#limit("down", `OpenSubtitles isn't working: ${message}`, 10 * MINUTE);
    throw new Error(`OpenSubtitles: ${message}`);
  }

  /** Log in when there is a login (it raises the daily limit); tokens last a day. */
  async #logIn(key, signal) {
    if (!this.username || !this.password) return;
    if (key.token && Date.now() - key.tokenAt < 23 * HOUR) return;
    key.token = null;
    const data = await this.#request(key, "POST", "/login", { body: { username: this.username, password: this.password }, signal });
    key.token = data.token;
    key.tokenAt = Date.now();
    // VIP accounts are told to use another server.
    const host = String(data.base_url || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!this.fixedBase && /^([a-z0-9-]+\.)+opensubtitles\.com$/i.test(host)) key.base = `https://${host}/api/v1`;
  }

  /**
   * English subtitles for a title, best first: [{ fileId, release, hashMatch, hearingImpaired }].
   * `names`: what the video file is and was called, to pick the same release.
   */
  async search({ kind, imdbId, tmdbId, season, episode, hash, names = [] }, { signal } = {}) {
    const tv = kind === "tv";
    const params = { languages: "en" };
    if (hash) params.moviehash = hash;
    if (tv) Object.assign(params, { parent_tmdb_id: tmdbId, season_number: season, episode_number: episode });
    else if (imdbId) params.imdb_id = Number(String(imdbId).replace(/^tt/, ""));
    else params.tmdb_id = tmdbId;
    const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]).sort(([a], [b]) => (a < b ? -1 : 1)));
    const { data } = await this.#withKey(key => this.#request(key, "GET", `/subtitles?${query}`, { signal }));

    const imdb = Number(String(imdbId || "").replace(/^tt/, "")) || null;
    const rightTitle = f => {
      if (!f) return true;
      const differs = (a, b) => a != null && b != null && Number(a) !== 0 && Number(a) !== Number(b);
      if (!tv) return imdb && f.imdb_id ? !differs(f.imdb_id, imdb) : !differs(f.tmdb_id, tmdbId);
      const same = (a, b) => a == null || Number(a) === Number(b); // a special's season is 0
      return !differs(f.parent_tmdb_id, tmdbId) && same(f.season_number, season) && same(f.episode_number, episode);
    };

    return (data || [])
      .map(entry => entry.attributes || {})
      .filter(a => String(a.language).toLowerCase() === "en" && a.files?.length === 1)
      .filter(a => !a.foreign_parts_only && !a.ai_translated && !a.machine_translated && rightTitle(a.feature_details))
      .map(a => ({
        fileId: a.files[0].file_id,
        release: a.release || a.files[0].file_name || "",
        hashMatch: Boolean(a.moviehash_match),
        hearingImpaired: Boolean(a.hearing_impaired),
        rank: (a.moviehash_match ? 1000 : 0) +
          100 * releaseMatch(a.release, names) +
          (a.from_trusted ? 10 : 0) - (a.hearing_impaired ? 15 : 0) +
          Math.min(Math.log10((a.download_count || 0) + 1) * 4, 20)
      }))
      .sort((a, b) => b.rank - a.rank);
  }

  /** Download a subtitle (this counts towards the daily limit): { text, remaining, more, resetAt }. */
  async download(fileId, { signal } = {}) {
    const data = await this.#withKey(async key => {
      await this.#logIn(key, signal);
      const ask = () => this.#request(key, "POST", "/download", { body: { file_id: fileId, sub_format: "srt" }, login: true, signal });
      let data;
      try {
        data = await ask();
      } catch (error) {
        if (error.status !== 401 || !key.token) throw error;
        key.token = null; // expired early: log in again, once
        await this.#logIn(key, signal);
        data = await ask();
      }
      const reset = Date.parse(data.reset_time_utc);
      key.resetAt = Number.isFinite(reset) ? reset : null;
      key.remaining = Number.isFinite(data.remaining) ? data.remaining : null;
      if (key.remaining === 0) {
        const ms = key.resetAt ? key.resetAt - Date.now() : 6 * HOUR;
        key.limit = this.#limit("quota", "The daily download limit is used up", Math.max(ms, MINUTE));
      }
      return data;
    });
    if (!data.link || (!this.fixedBase && !data.link.startsWith("https://"))) throw new Error("OpenSubtitles gave no download link");

    let response;
    let bytes;
    try {
      response = await fetch(data.link, {
        headers: { "User-Agent": this.userAgent },
        signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])])
      });
      if (response.ok && Number(response.headers.get("content-length")) > MAX_SUBTITLE) throw new Error("the file is too large");
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`The subtitle could not be downloaded: ${error.message}`);
    }
    if (!response.ok) throw new Error(`The subtitle could not be downloaded: HTTP ${response.status}`);
    const reset = Date.parse(data.reset_time_utc);
    return {
      text: bytes.toString("utf8").replace(/^﻿/, ""),
      ...this.#left(),
      resetAt: Number.isFinite(reset) ? reset : null
    };
  }
}
