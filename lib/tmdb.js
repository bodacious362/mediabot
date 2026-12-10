// Minimal TheMovieDB (v3 API) client with an on-disk response cache.
//
// Set TMDB_API_KEY to either a v3 "API Key" or a v4 "API Read Access Token"
// (both are on https://www.themoviedb.org/settings/api).
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const API = "https://api.themoviedb.org/3";
const CACHE_TTL = 7 * 24 * 3600 * 1000; // a week
const MAX_IN_FLIGHT = 8;

export class TmdbError extends Error {}

export class TmdbClient {
  constructor({ apiKey = process.env.TMDB_API_KEY, cacheDir } = {}) {
    this.apiKey = (apiKey || "").trim();
    this.cacheDir = cacheDir;
    this.inFlight = 0;
    this.waiting = [];
    this.pending = new Map(); // url -> promise, so parallel lookups share one request
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  async #slot(task) {
    if (this.inFlight >= MAX_IN_FLIGHT) await new Promise(resolve => this.waiting.push(resolve));
    this.inFlight++;
    try {
      return await task();
    } finally {
      this.inFlight--;
      this.waiting.shift()?.();
    }
  }

  #cacheFile(url) {
    return path.join(this.cacheDir, crypto.createHash("sha1").update(url).digest("hex") + ".json");
  }

  async #readCache(url) {
    if (!this.cacheDir) return null;
    try {
      const file = this.#cacheFile(url);
      const stat = await fs.stat(file);
      if (Date.now() - stat.mtimeMs > CACHE_TTL) return null;
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      return null;
    }
  }

  async #writeCache(url, data) {
    if (!this.cacheDir) return;
    await fs.mkdir(this.cacheDir, { recursive: true });
    const file = this.#cacheFile(url);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data));
    await fs.rename(tmp, file);
  }

  /** GET an API path; responses are cached on disk. */
  async request(endpoint, params = {}, { signal } = {}) {
    if (!this.apiKey) {
      throw new TmdbError(
        "No TheMovieDB API key. Set the TMDB_API_KEY environment variable (v3 API key or v4 read access token) and restart the server."
      );
    }

    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    }
    const url = `${API}/${endpoint}?${query}`;

    const cached = await this.#readCache(url);
    if (cached) return cached;

    if (this.pending.has(url)) return this.pending.get(url);

    const promise = this.#slot(() => this.#fetch(url, signal)).then(async data => {
      await this.#writeCache(url, data).catch(() => {});
      return data;
    });
    this.pending.set(url, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(url);
    }
  }

  async #fetch(url, signal) {
    const bearer = this.apiKey.startsWith("eyJ"); // v4 tokens are JWTs
    const target = bearer ? url : `${url}${url.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(this.apiKey)}`;
    const headers = { Accept: "application/json" };
    if (bearer) headers.Authorization = `Bearer ${this.apiKey}`;

    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let response;
      try {
        response = await fetch(target, { headers, signal });
      } catch (error) {
        if (error.name === "AbortError" || attempt >= 3) throw error;
        await sleep(1000 * (attempt + 1), signal);
        continue;
      }

      if (response.ok) return response.json();

      if ((response.status === 429 || response.status >= 500) && attempt < 4) {
        const wait = Number(response.headers.get("retry-after")) || attempt + 1;
        await sleep(wait * 1000, signal);
        continue;
      }

      const body = await response.json().catch(() => ({}));
      if (response.status === 401) {
        throw new TmdbError(`TheMovieDB rejected the API key: ${body.status_message || "unauthorized"}`);
      }
      throw new TmdbError(`TheMovieDB request failed (HTTP ${response.status}): ${body.status_message || ""}`.trim());
    }
  }

  /** Search movies by title, optionally limited to a year. */
  async searchMovie(title, { year, language, signal } = {}) {
    const data = await this.request("search/movie", { query: title, year, language, include_adult: false }, { signal });
    // Like FileBot, ignore entries without a release date: they are mostly
    // placeholders, and a title such as "2012" would otherwise look like a perfect match.
    return (data.results || []).map(toMovie).filter(movie => movie.year);
  }

  /** Full details for one movie, with alternative titles and release info. */
  async movie(id, { language, signal } = {}) {
    const data = await this.request(
      `movie/${id}`,
      { language, append_to_response: "alternative_titles,release_dates,credits" },
      { signal }
    );
    return toMovieDetails(data);
  }

  /** Look a movie up by IMDb id (tt1234567). */
  async findByImdb(imdbId, { language, signal } = {}) {
    const data = await this.request(`find/${imdbId}`, { external_source: "imdb_id", language }, { signal });
    return (data.movie_results || []).map(toMovie);
  }

  /** Search TV shows by name, optionally limited to the year of the first episode. */
  async searchTv(name, { year, language, signal } = {}) {
    const data = await this.request(
      "search/tv",
      { query: name, first_air_date_year: year, language, include_adult: false },
      { signal }
    );
    // As with movies, shows that never aired are mostly placeholders.
    return (data.results || []).map(toShow).filter(show => show.year);
  }

  /** Full details for one TV show: IMDb id, genres, US content rating, seasons. */
  async tvShow(id, { language, signal } = {}) {
    const data = await this.request(
      `tv/${id}`,
      { language, append_to_response: "alternative_titles,content_ratings,external_ids,credits" },
      { signal }
    );
    return toShowDetails(data);
  }

  /** One season's episodes: [{ episode, name, airdate, runtime }]. */
  async tvSeason(id, season, { language, signal } = {}) {
    const data = await this.request(`tv/${id}/season/${season}`, { language }, { signal });
    return (data.episodes || []).map(e => ({
      episode: e.episode_number,
      name: e.name || null,
      airdate: e.air_date || null,
      runtime: e.runtime || null
    }));
  }

  /** TV shows for an IMDb id, which may be the show's or one of its episodes'. */
  async findTvByImdb(imdbId, { language, signal } = {}) {
    const data = await this.request(`find/${imdbId}`, { external_source: "imdb_id", language }, { signal });
    const shows = (data.tv_results || []).map(toShow);
    const showIds = [...new Set([...(data.tv_episode_results || []), ...(data.tv_season_results || [])].map(e => e.show_id))];
    for (const id of showIds.filter(id => id && !shows.some(s => s.id === id))) {
      shows.push(await this.tvShow(id, { language, signal }));
    }
    return shows;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });
}

const yearOf = date => (date && /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null);

function toMovie(it) {
  const name = it.title || it.original_title;
  return {
    id: it.id,
    name,
    year: yearOf(it.release_date),
    released: it.release_date || null,
    popularity: it.popularity || 0,
    language: it.original_language || null,
    originalTitle: it.original_title || null,
    aliases: it.original_title && it.original_title !== name ? [it.original_title] : []
  };
}

function toMovieDetails(it) {
  const movie = toMovie(it);
  const alternatives = (it.alternative_titles?.titles || [])
    .filter(t => ["US", "GB"].includes(t.iso_3166_1))
    .map(t => t.title)
    .filter(t => t && t.length >= 2 && t !== movie.name);
  const usRelease = (it.release_dates?.results || []).find(r => r.iso_3166_1 === "US");
  const certifications = (usRelease?.release_dates || []).map(d => d.certification?.trim()).filter(Boolean);
  return {
    ...movie,
    runtime: it.runtime || null,
    imdb: it.imdb_id || null,
    aliases: [...new Set([...movie.aliases, ...alternatives])],
    genres: (it.genres || []).map(g => g.name),
    collection: it.belongs_to_collection?.name || null,
    studios: companies(it),
    directors: [...new Set((it.credits?.crew || []).filter(c => c.job === "Director").map(c => c.name))].slice(0, 2),
    cast: topCast(it),
    certification: certifications[0] || null,
    certifications: [...new Set(certifications)],
    overview: it.overview || null
  };
}

/** The first five people in the cast list, in billing order. */
const topCast = it =>
  [...(it.credits?.cast || [])].sort((a, b) => (a.order ?? 99) - (b.order ?? 99)).map(c => c.name).filter(Boolean).slice(0, 5);

/** Who made it: the first few production companies ("Pixar", "Walt Disney Pictures"). */
const companies = it => [...new Set((it.production_companies || []).map(c => c.name).filter(Boolean))].slice(0, 2);

function toShow(it) {
  const name = it.name || it.original_name;
  return {
    id: it.id,
    name,
    year: yearOf(it.first_air_date),
    released: it.first_air_date || null,
    popularity: it.popularity || 0,
    language: it.original_language || null,
    originalTitle: it.original_name || null,
    aliases: it.original_name && it.original_name !== name ? [it.original_name] : []
  };
}

function toShowDetails(it) {
  const show = toShow(it);
  const alternatives = (it.alternative_titles?.results || [])
    .filter(t => ["US", "GB"].includes(t.iso_3166_1))
    .map(t => t.title)
    .filter(t => t && t.length >= 2 && t !== show.name);
  const certifications = (it.content_ratings?.results || [])
    .filter(r => r.iso_3166_1 === "US")
    .map(r => r.rating?.trim())
    .filter(Boolean);
  return {
    ...show,
    runtime: it.episode_run_time?.[0] || null,
    imdb: it.external_ids?.imdb_id || null,
    tvdb: it.external_ids?.tvdb_id || null,
    aliases: [...new Set([...show.aliases, ...alternatives])],
    genres: (it.genres || []).map(g => g.name),
    collection: null,
    // For a show, the network says more about who made it than its production companies.
    // A show has no single director: its creators stand in.
    directors: (it.created_by || []).map(c => c.name).filter(Boolean).slice(0, 2),
    cast: topCast(it),
    studios: (it.networks || []).length ? [...new Set(it.networks.map(n => n.name))].slice(0, 2) : companies(it),
    certification: certifications[0] || null,
    certifications: [...new Set(certifications)],
    seasons: it.number_of_seasons ?? null,
    episodes: it.number_of_episodes ?? null,
    network: it.networks?.[0]?.name || null,
    status: it.status || null,
    overview: it.overview || null
  };
}
