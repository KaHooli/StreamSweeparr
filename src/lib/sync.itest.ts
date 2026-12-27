import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

/**
 * Sync against a real database with the provider HTTP layer stubbed.
 *
 * The interesting behaviour is all persistence-shaped and invisible to a unit
 * test: which titles get pruned, which lookups are skipped as still fresh, and
 * what a failed lookup leaves behind in the snapshot (a wrong answer here makes
 * the sweep re-monitor a library).
 */

let radarrMovies: unknown[] = [];
let sonarrSeries: unknown[] = [];
let sonarrEpisodes: Record<number, unknown[]> = {};
/** tmdbId -> availability, or the string "404" / "error" to fail the lookup. */
let tmdbAvailability: Record<number, unknown> = {};
let tmdbCalls: number[] = [];
/** Set to make reading an instance's tags fail. */
let tagsFail = false;
/** How often the whole Radarr library was listed — a scoped sync must not. */
let radarrListCalls = 0;
/** tmdbId -> the Watchmode id a search resolves to (absent = unmapped title). */
let watchmodeIds: Record<number, number> = {};
/** Watchmode id -> title sources, or the string "error" to fail the lookup. */
let watchmodeSources: Record<number, unknown> = {};
/** Watchmode's episode list per title id — the TV equivalent of the above. */
let watchmodeEpisodes: Record<number, unknown[]> = {};
let watchmodeSourceCalls: number[] = [];
/** Per-episode availability fetches — the metered call the TV cache saves. */
let watchmodeEpisodeCalls: number[] = [];
let watchmodeSearchCalls = 0;
/** Plan probes — a movies-only install has no changes feed to earn one. */
let watchmodePlanProbes = 0;

class TmdbNotFound extends Error {
  status = 404;
}

vi.mock("./arr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./arr")>();
  return {
    ...actual,
    RadarrClient: class {
      async getMovies() {
        radarrListCalls++;
        return radarrMovies;
      }
      async getMovie(id: number) {
        return byId(radarrMovies, id, actual.ArrError);
      }
      async getTags() {
        if (tagsFail) throw new Error("tags unavailable");
        return [{ id: 1, label: "ss-skip" }];
      }
    },
    SonarrClient: class {
      async getSeries() {
        return sonarrSeries;
      }
      async getSeriesById(id: number) {
        return byId(sonarrSeries, id, actual.ArrError);
      }
      async getTags() {
        return [{ id: 1, label: "ss-skip" }];
      }
      async getEpisodes(seriesId: number) {
        return sonarrEpisodes[seriesId] ?? [];
      }
    },
  };
});

/** A scoped sync asks for one title at a time; an unknown id is a 404. */
function byId(
  items: unknown[],
  id: number,
  ArrErrorClass: new (message: string, status?: number) => Error
) {
  const found = items.find((i) => (i as { id: number }).id === id);
  if (!found) throw new ArrErrorClass(`no such title ${id}`, 404);
  return found;
}

vi.mock("./tmdb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tmdb")>();
  return {
    ...actual,
    isTmdbNotFound: (e: unknown) => e instanceof TmdbNotFound,
    TmdbClient: class {
      async movieWatchProviders(tmdbId: number) {
        tmdbCalls.push(tmdbId);
        const entry = tmdbAvailability[tmdbId];
        if (entry === "404") throw new TmdbNotFound("gone");
        if (entry === "error") throw new Error("tmdb unreachable");
        return entry ?? {};
      }
    },
  };
});

/**
 * Watchmode, stubbed at the client. Only the movie-facing calls are modelled:
 * the TV path has its own coverage, and what is being pinned here is that a
 * movie asks the title-level sources endpoint and nothing else.
 */
vi.mock("./watchmode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./watchmode")>();
  return {
    ...actual,
    WatchmodeClient: class {
      keyCount = 1;
      activeKeyNumber = 1;
      async sources() {
        return [{ id: WM_NETFLIX, name: "Netflix", type: "sub", logo_100px: WM_LOGO }];
      }
      async detectPlan() {
        watchmodePlanProbes++;
        return "free" as const;
      }
      async findTitleId(opts: { tmdbId?: number | null }) {
        watchmodeSearchCalls++;
        return (opts.tmdbId && watchmodeIds[opts.tmdbId]) ?? null;
      }
      async titleSources(id: number) {
        watchmodeSourceCalls.push(id);
        const entry = watchmodeSources[id];
        if (entry === "error") throw new Error("watchmode unreachable");
        return entry ?? [];
      }
      async titleEpisodes(id: number) {
        watchmodeEpisodeCalls.push(id);
        return watchmodeEpisodes[id] ?? [];
      }
    },
  };
});

// The Watchmode title-map import downloads ~78MB; never in a test.
vi.mock("./titlemap", () => ({
  refreshTitleMap: async () => ({ status: "skipped_recent", rowCount: 0 }),
  lookupWatchmodeId: async () => null,
  TITLE_MAP_TTL_MS: 1,
}));

import { prisma } from "@/lib/db";
import { runSync, MOVIE_TTL_MS } from "@/lib/sync";
import {
  DEFAULT_WATCHMODE_CACHE_DAYS,
  watchmodeCacheTtlMs,
} from "@/lib/watchmodeCache";

/** The Watchmode cache window these tests run under (the stored default). */
const WM_TTL_MS = watchmodeCacheTtlMs(DEFAULT_WATCHMODE_CACHE_DAYS);
import { resetDatabase, makeSettings, makeConnection, makeMediaItem } from "@/test/dbHelpers";

const NETFLIX = 8;
/** Watchmode numbers its sources differently from TMDB — deliberately not 8. */
const WM_NETFLIX = 203;
const WM_LOGO = "https://cdn.watchmode.test/netflix.png";
const WM_DEEP_LINK = "https://www.netflix.com/title/123";

/** TMDB availability payload placing a title on Netflix in the US. */
const onNetflix = {
  US: { flatrate: [{ provider_id: NETFLIX, provider_name: "Netflix", logo_path: "/n.jpg" }] },
};

const movie = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  title: `Movie ${id}`,
  year: 2020,
  monitored: true,
  hasFile: true,
  tmdbId: 1000 + id,
  movieFile: { id: 500 + id },
  images: [],
  tags: [],
  ...over,
});

async function radarrSettings() {
  return makeSettings({
    tmdbApiKey: "tmdb-key",
    tmdbRegions: ["US"],
    tmdbProviderIds: [NETFLIX],
    tmdbCountedTypes: ["flatrate"],
  });
}

/**
 * The same Radarr install with movies switched to Watchmode. The TMDB values
 * are left in place on purpose: a switch must not need them cleared, and their
 * presence must not make TMDB the thing that answers.
 */
async function watchmodeMovieSettings() {
  return makeSettings({
    movieProvider: "WATCHMODE",
    watchmodeApiKeys: ["wm-key"],
    watchmodeApiKey: "wm-key",
    countries: ["US"],
    serviceIds: [WM_NETFLIX],
    countedTypes: ["sub"],
    tmdbApiKey: "tmdb-key",
    tmdbRegions: ["US"],
    tmdbProviderIds: [NETFLIX],
    tmdbCountedTypes: ["flatrate"],
  });
}

/** Watchmode title-sources payload placing a title on Netflix in the US. */
const wmOnNetflix = [
  {
    source_id: WM_NETFLIX,
    name: "Netflix",
    type: "sub",
    region: "US",
    web_url: WM_DEEP_LINK,
  },
];

beforeEach(async () => {
  await resetDatabase();
  radarrMovies = [];
  sonarrSeries = [];
  sonarrEpisodes = {};
  tmdbAvailability = {};
  tmdbCalls = [];
  radarrListCalls = 0;
  tagsFail = false;
  watchmodeIds = {};
  watchmodeSources = {};
  watchmodeEpisodes = {};
  watchmodeSourceCalls = [];
  watchmodeEpisodeCalls = [];
  watchmodeSearchCalls = 0;
  watchmodePlanProbes = 0;
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe("syncRadarr — snapshot", () => {
  it("records availability and the file id for each movie", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1), movie(2)];
    tmdbAvailability = { 1001: onNetflix };

    const result = await runSync();
    expect(result.movies).toBe(2);
    expect(result.onStreamingMovies).toBe(1);
    expect(result.movieProviderCalls).toBe(2);

    const rows = await prisma.mediaItem.findMany({ orderBy: { arrId: "asc" } });
    expect(rows.map((r) => r.onStreaming)).toEqual([true, false]);
    expect(rows.map((r) => r.movieFileId)).toEqual([501, 502]);
    expect(rows[0].providerSyncedAt).not.toBeNull();
    expect(rows[0].streamingInfo).toMatchObject([{ name: "Netflix", type: "flatrate" }]);
  });

  it("marks a failed lookup unknown rather than 'not on streaming'", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    tmdbAvailability = { 1001: "error" };

    const result = await runSync();
    const row = await prisma.mediaItem.findFirstOrThrow();
    // streamingUnknown is what stops the sweep re-monitoring the library during
    // a TMDB outage, and the freshness clock must not start on a non-answer.
    expect(row.streamingUnknown).toBe(true);
    expect(row.onStreaming).toBe(false);
    expect(row.providerSyncedAt).toBeNull();
    expect(result.errors.length).toBe(1);
  });

  it("flags a movie TMDB no longer knows about, without deleting it", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    tmdbAvailability = { 1001: "404" };

    const result = await runSync();
    expect(result.tmdbMissingMovies).toBe(1);
    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.tmdbMissing).toBe(true);
    // Sync stays read-only; removal is the sweep's decision.
    expect(await prisma.mediaItem.count()).toBe(1);
  });

  it("never looks up a title carrying the skip tag", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1, { tags: [1] })];

    const result = await runSync();
    expect(result.taggedSkipped).toBe(1);
    expect(tmdbCalls).toEqual([]);
    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.skipped).toBe(true);
    expect(row.streamingUnknown).toBe(true);
  });

  it("records a movie with no TMDB id as unknown", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1, { tmdbId: undefined })];

    await runSync();
    expect(tmdbCalls).toEqual([]);
    expect((await prisma.mediaItem.findFirstOrThrow()).streamingUnknown).toBe(true);
  });
});

describe("syncRadarr — freshness window", () => {
  it("serves a recently-looked-up movie from cache instead of calling TMDB", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      onStreaming: true,
      providerSyncedAt: new Date(Date.now() - 60 * 1000),
    });
    radarrMovies = [movie(1, { monitored: false })];

    const result = await runSync();
    expect(tmdbCalls).toEqual([]);
    expect(result.movieSkipped).toBe(1);
    expect(result.onStreamingMovies).toBe(1);

    // Metadata still refreshes even when availability is reused.
    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.monitored).toBe(false);
    expect(row.onStreaming).toBe(true);
  });

  it("re-checks once the window has passed", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      providerSyncedAt: new Date(Date.now() - MOVIE_TTL_MS - 1000),
    });
    radarrMovies = [movie(1)];

    await runSync();
    expect(tmdbCalls).toEqual([1001]);
  });

  it("re-checks a title whose last lookup failed, however recent", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      streamingUnknown: true,
      providerSyncedAt: new Date(),
    });
    radarrMovies = [movie(1)];

    await runSync();
    expect(tmdbCalls).toEqual([1001]);
  });

  it("re-checks a title that has just had its skip tag removed", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      skipped: true,
      providerSyncedAt: new Date(),
    });
    radarrMovies = [movie(1)];

    await runSync();
    expect(tmdbCalls).toEqual([1001]);
    expect((await prisma.mediaItem.findFirstOrThrow()).skipped).toBe(false);
  });
});

describe("syncRadarr — pruning", () => {
  it("removes rows for titles no longer in Radarr, and keeps the rest", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, tmdbId: 1001, title: "Still there" });
    await makeMediaItem(conn.id, { arrId: 2, tmdbId: 1002, title: "Deleted from Radarr" });
    radarrMovies = [movie(1)];

    await runSync();
    const rows = await prisma.mediaItem.findMany();
    expect(rows.map((r) => r.arrId)).toEqual([1]);
  });

  it("keeps rows belonging to another connection", async () => {
    await radarrSettings();
    const a = await makeConnection({ name: "A", baseUrl: "http://a:7878" });
    const b = await makeConnection({ name: "B", baseUrl: "http://b:7878" });
    await makeMediaItem(a.id, { arrId: 1, tmdbId: 1001 });
    await makeMediaItem(b.id, { arrId: 1, tmdbId: 1001 });
    radarrMovies = [movie(1)];

    await runSync();
    // Both connections are enabled and both report movie 1, so both survive.
    expect(await prisma.mediaItem.count()).toBe(2);
  });

  it("empties the snapshot when Radarr reports an empty library", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, tmdbId: 1001 });
    radarrMovies = [];

    await runSync();
    expect(await prisma.mediaItem.count()).toBe(0);
  });
});

describe("syncRadarr — Watchmode as the movie provider", () => {
  it("answers from Watchmode, with deep links, and never asks TMDB", async () => {
    await watchmodeMovieSettings();
    await makeConnection();
    radarrMovies = [movie(1), movie(2)];
    watchmodeIds = { 1001: 55501, 1002: 55502 };
    watchmodeSources = { 55501: wmOnNetflix };

    const result = await runSync();

    expect(result.movies).toBe(2);
    expect(result.onStreamingMovies).toBe(1);
    expect(result.movieProviderCalls).toBe(2);
    // The TMDB key is still stored; it must not be what answered.
    expect(tmdbCalls).toEqual([]);
    expect(watchmodeSourceCalls).toEqual([55501, 55502]);

    const rows = await prisma.mediaItem.findMany({ orderBy: { arrId: "asc" } });
    expect(rows.map((r) => r.onStreaming)).toEqual([true, false]);
    // The resolved id is kept so the next sync skips the metered search.
    expect(rows.map((r) => r.watchmodeId)).toEqual([55501, 55502]);
    expect(rows[0].providerSyncedAt).not.toBeNull();
    // Unlike a TMDB answer, this one carries a link straight to the film.
    expect(rows[0].streamingInfo).toMatchObject([
      { sourceId: WM_NETFLIX, name: "Netflix", type: "sub", webUrl: WM_DEEP_LINK, logo: WM_LOGO },
    ]);
  });

  it("counts only the services and types the user selected", async () => {
    await watchmodeMovieSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    // Right service, but rentable only — and "rent" is not a counted type here.
    watchmodeSources = {
      55501: [{ source_id: WM_NETFLIX, name: "Netflix", type: "rent", region: "US" }],
    };

    const result = await runSync();
    expect(result.onStreamingMovies).toBe(0);
    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.onStreaming).toBe(false);
    expect(row.streamingUnknown).toBe(false);
  });

  it("leaves an unmapped title unknown rather than 'not on streaming'", async () => {
    await watchmodeMovieSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    // No entry in the id map and no search hit.

    const result = await runSync();
    expect(result.onStreamingMovies).toBe(0);
    expect(watchmodeSourceCalls).toEqual([]);

    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.streamingUnknown).toBe(true);
    expect(row.onStreaming).toBe(false);
    // Nothing was learned, so the freshness clock must not start.
    expect(row.providerSyncedAt).toBeNull();
  });

  it("keeps the resolved id when the lookup itself fails", async () => {
    await watchmodeMovieSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: "error" };

    const result = await runSync();
    expect(result.errors).toHaveLength(1);

    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.streamingUnknown).toBe(true);
    expect(row.providerSyncedAt).toBeNull();
    // The mapping is still good; only the availability call failed.
    expect(row.watchmodeId).toBe(55501);
  });

  it("reuses a stored Watchmode id instead of searching again", async () => {
    await watchmodeMovieSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeSources = { 55501: wmOnNetflix };
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      watchmodeId: 55501,
      providerSyncedAt: null,
    });

    await runSync();
    expect(watchmodeSearchCalls).toBe(0);
    expect(watchmodeSourceCalls).toEqual([55501]);
  });

  it("clears a stale tmdbMissing flag rather than sweeping on it", async () => {
    await watchmodeMovieSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: wmOnNetflix };
    // Flagged by an earlier TMDB-backed sync. Nothing consults TMDB now, so
    // leaving it set would let a sweep delete the movie on a stale verdict.
    await makeMediaItem(conn.id, { arrId: 1, tmdbId: 1001, tmdbMissing: true });

    await runSync();
    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row.tmdbMissing).toBe(false);
  });

  it("holds a movie for the TV freshness window, not the 24-hour one", async () => {
    await watchmodeMovieSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: wmOnNetflix };
    // Older than the TMDB window, well inside the Watchmode one: a credit per
    // movie per day is exactly what this window exists to prevent.
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      watchmodeId: 55501,
      providerSyncedAt: new Date(Date.now() - MOVIE_TTL_MS - 1000),
    });

    const result = await runSync();
    expect(result.movieSkipped).toBe(1);
    expect(watchmodeSourceCalls).toEqual([]);
  });

  it("re-checks once the Watchmode window has passed", async () => {
    await watchmodeMovieSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: wmOnNetflix };
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      watchmodeId: 55501,
      providerSyncedAt: new Date(Date.now() - WM_TTL_MS - 1000),
    });

    const result = await runSync();
    expect(result.movieSkipped).toBe(0);
    expect(watchmodeSourceCalls).toEqual([55501]);
  });

  it("re-checks sooner when the cache window is shortened", async () => {
    await watchmodeMovieSettings();
    await makeSettings({ watchmodeCacheDays: 1 });
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: wmOnNetflix };
    // Two days old: inside the 7-day default, outside the configured one.
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      watchmodeId: 55501,
      providerSyncedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    });

    const result = await runSync();
    expect(result.movieSkipped).toBe(0);
    expect(watchmodeSourceCalls).toEqual([55501]);
  });

  it("holds an answer longer when the cache window is lengthened", async () => {
    await watchmodeMovieSettings();
    await makeSettings({ watchmodeCacheDays: 30 });
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: wmOnNetflix };
    // Past the 7-day default, so this only skips because the window was raised.
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      watchmodeId: 55501,
      providerSyncedAt: new Date(Date.now() - WM_TTL_MS - 1000),
    });

    const result = await runSync();
    expect(result.movieSkipped).toBe(1);
    expect(watchmodeSourceCalls).toEqual([]);
  });

  it("looks every movie up again when caching is switched off", async () => {
    await watchmodeMovieSettings();
    await makeSettings({ watchmodeCacheDays: 0 });
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };
    watchmodeSources = { 55501: wmOnNetflix };
    // Looked up a moment ago: fresh under any window except no window at all.
    await makeMediaItem(conn.id, {
      arrId: 1,
      tmdbId: 1001,
      watchmodeId: 55501,
      providerSyncedAt: new Date(),
    });

    const result = await runSync();
    expect(result.movieSkipped).toBe(0);
    expect(watchmodeSourceCalls).toEqual([55501]);
  });

  it("does not probe the Watchmode plan when there is no Sonarr to use it", async () => {
    await watchmodeMovieSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    watchmodeIds = { 1001: 55501 };

    await runSync();
    // The changes feed is episode-shaped, so the probe would buy nothing.
    expect(watchmodePlanProbes).toBe(0);
  });
});

describe("runSync — configuration guards", () => {
  it("refuses to run for Radarr without TMDB configured", async () => {
    await makeSettings({ tmdbApiKey: null, tmdbRegions: [], tmdbProviderIds: [] });
    await makeConnection();
    await expect(runSync()).rejects.toThrow(/TMDB API key/);
  });

  it("refuses to run for Radarr on Watchmode without a Watchmode key", async () => {
    await makeSettings({ movieProvider: "WATCHMODE", countries: ["US"], serviceIds: [WM_NETFLIX] });
    await makeConnection();
    // The message has to name the half of the library that is blocked: with a
    // movie provider to choose from, "needed for TV" is no longer a safe guess.
    await expect(runSync()).rejects.toThrow(/Watchmode API key.*needed for movies/);
  });

  it("does not require TMDB when Watchmode answers movies", async () => {
    await makeSettings({
      movieProvider: "WATCHMODE",
      watchmodeApiKeys: ["wm-key"],
      watchmodeApiKey: "wm-key",
      countries: ["US"],
      serviceIds: [WM_NETFLIX],
      countedTypes: ["sub"],
      tmdbApiKey: null,
      tmdbRegions: [],
      tmdbProviderIds: [],
    });
    await makeConnection();
    radarrMovies = [movie(1)];

    const result = await runSync();
    expect(result.movies).toBe(1);
    expect(result.errors).toEqual([]);
  });

  it("ignores disabled connections", async () => {
    await radarrSettings();
    await makeConnection({ enabled: false });
    radarrMovies = [movie(1)];

    const result = await runSync();
    expect(result.connections).toBe(0);
    expect(await prisma.mediaItem.count()).toBe(0);
  });
});

describe("runSync — scoped to named titles", () => {
  it("fetches only the named title, not the whole library", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1), movie(2), movie(3)];
    tmdbAvailability = { 1002: onNetflix };

    const result = await runSync(undefined, {
      targets: [{ connectionId: conn.id, type: "MOVIE", arrId: 2 }],
    });

    expect(result.movies).toBe(1);
    expect(radarrListCalls).toBe(0);
    // One TMDB call for one title, rather than one per movie in the library.
    expect(tmdbCalls).toEqual([1002]);
    const rows = await prisma.mediaItem.findMany();
    expect(rows.map((r) => r.arrId)).toEqual([2]);
    expect(rows[0].onStreaming).toBe(true);
  });

  it("does not prune the rest of the library it never looked at", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    // A snapshot from an earlier full sync.
    await makeMediaItem(conn.id, { arrId: 1, title: "Old" });
    await makeMediaItem(conn.id, { arrId: 2, title: "Also Old" });
    radarrMovies = [movie(1), movie(2), movie(3)];

    await runSync(undefined, { targets: [{ connectionId: conn.id, type: "MOVIE", arrId: 3 }] });

    const rows = await prisma.mediaItem.findMany({ orderBy: { arrId: "asc" } });
    expect(rows.map((r) => r.arrId)).toEqual([1, 2, 3]);
  });

  it("ignores the freshness window when told to force", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1)];
    tmdbAvailability = { 1001: onNetflix };
    // Looked up a moment ago, so an ordinary sync would serve it from cache.
    await makeMediaItem(conn.id, { arrId: 1, tmdbId: 1001, providerSyncedAt: new Date() });

    const targets = [{ connectionId: conn.id, type: "MOVIE" as const, arrId: 1 }];
    await runSync(undefined, { targets });
    expect(tmdbCalls).toEqual([]);

    await runSync(undefined, { targets, force: true });
    expect(tmdbCalls).toEqual([1001]);
  });

  it("skips connections none of the targets live on", async () => {
    await radarrSettings();
    const first = await makeConnection({ baseUrl: "http://r1:7878" });
    const second = await makeConnection({ baseUrl: "http://r2:7878" });
    radarrMovies = [movie(1)];

    const result = await runSync(undefined, {
      targets: [{ connectionId: second.id, type: "MOVIE", arrId: 1 }],
    });

    expect(result.connections).toBe(1);
    const rows = await prisma.mediaItem.findMany();
    expect(rows.map((r) => r.connectionId)).toEqual([second.id]);
    expect(rows.every((r) => r.connectionId !== first.id)).toBe(true);
  });

  it("shrugs off a title that has already been removed again", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    radarrMovies = [movie(1)];

    const result = await runSync(undefined, {
      targets: [
        { connectionId: conn.id, type: "MOVIE", arrId: 1 },
        { connectionId: conn.id, type: "MOVIE", arrId: 99 },
      ],
    });

    expect(result.movies).toBe(1);
    expect(result.errors).toEqual([]);
  });
});

describe("syncSonarr — episodes the provider does not answer for", () => {
  /** Sonarr's view: a 3-episode season whose finale is split into two parts. */
  const sonarrShow = {
    id: 1,
    title: "Friends",
    year: 1994,
    monitored: true,
    tmdbId: 2001,
    tags: [],
    seasons: [{ seasonNumber: 1, monitored: true }],
  };
  const arrEpisode = (n: number) => ({
    id: 100 + n,
    seriesId: 1,
    seasonNumber: 1,
    episodeNumber: n,
    title: `Episode ${n}`,
    airDateUtc: "2004-01-01T00:00:00Z",
    monitored: true,
    hasFile: false,
  });
  const wmEpisode = (n: number) => ({
    id: 900 + n,
    season_number: 1,
    episode_number: n,
    sources: wmOnNetflix,
  });

  async function tvSettings() {
    return makeSettings({
      watchmodeApiKeys: ["wm-key"],
      watchmodeApiKey: "wm-key",
      countries: ["US"],
      serviceIds: [WM_NETFLIX],
      countedTypes: ["sub"],
      watchmodeCacheDays: 0,
    });
  }

  it("records an episode Watchmode never returned as unknown, not as absent", async () => {
    // Watchmode collapses the two-part finale into one record, so it answers
    // for E1 and E2 but never mentions E3. Stored as onStreaming:false that
    // reads as a confident "not on your services"; it has to read as silence.
    await tvSettings();
    await makeConnection({ type: "SONARR" });
    sonarrSeries = [sonarrShow];
    sonarrEpisodes = { 1: [arrEpisode(1), arrEpisode(2), arrEpisode(3)] };
    watchmodeIds = { 2001: 77701 };
    watchmodeEpisodes = { 77701: [wmEpisode(1), wmEpisode(2)] };

    await runSync();

    const eps = await prisma.episode.findMany({ orderBy: { episodeNumber: "asc" } });
    expect(eps.map((e) => e.onStreaming)).toEqual([true, true, false]);
    expect(eps.map((e) => e.streamingUnknown)).toEqual([false, false, true]);
  });

  it("keeps an answered-but-unavailable episode as a confident negative", async () => {
    // The distinction that matters: Watchmode DID return E3, its sources just
    // are not the user's. That is an answer, and must not become unknown.
    await tvSettings();
    await makeConnection({ type: "SONARR" });
    sonarrSeries = [sonarrShow];
    sonarrEpisodes = { 1: [arrEpisode(1), arrEpisode(2), arrEpisode(3)] };
    watchmodeIds = { 2001: 77701 };
    watchmodeEpisodes = {
      77701: [
        wmEpisode(1),
        wmEpisode(2),
        { id: 903, season_number: 1, episode_number: 3, sources: [] },
      ],
    };

    await runSync();

    const eps = await prisma.episode.findMany({ orderBy: { episodeNumber: "asc" } });
    expect(eps.map((e) => e.onStreaming)).toEqual([true, true, false]);
    expect(eps.map((e) => e.streamingUnknown)).toEqual([false, false, false]);
  });

  it("marks every episode unknown when the series lookup itself failed", async () => {
    await tvSettings();
    await makeConnection({ type: "SONARR" });
    sonarrSeries = [sonarrShow];
    sonarrEpisodes = { 1: [arrEpisode(1), arrEpisode(2)] };
    // No Watchmode id resolves, so nothing was asked about this series at all.
    watchmodeIds = {};

    await runSync();

    const eps = await prisma.episode.findMany({ orderBy: { episodeNumber: "asc" } });
    expect(eps.every((e) => e.streamingUnknown)).toBe(true);
    expect(eps.every((e) => !e.onStreaming)).toBe(true);
  });
});

describe("syncSonarr — newly aired episodes Watchmode has not listed yet", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const show = {
    id: 1,
    title: "Grey's Anatomy",
    year: 2005,
    monitored: true,
    tmdbId: 1416,
    tags: [],
    seasons: [{ seasonNumber: 23, monitored: true }],
  };
  /** A weekly season: E1 aired four weeks ago, E5 yesterday. */
  const arrEpisode = (n: number, airedDaysAgo = (5 - n) * 7 + 1) => ({
    id: 100 + n,
    seriesId: 1,
    seasonNumber: 23,
    episodeNumber: n,
    title: `Episode ${n}`,
    airDateUtc: new Date(Date.now() - airedDaysAgo * DAY).toISOString(),
    monitored: true,
    hasFile: false,
  });
  /** Watchmode's answer: listed, but only on services the user does not count. */
  const wmEpisode = (n: number, sources: unknown[] = wmOnNetflix) => ({
    id: 900 + n,
    season_number: 23,
    episode_number: n,
    sources,
  });

  async function setup(over: Record<string, unknown> = {}) {
    await makeSettings({
      watchmodeApiKeys: ["wm-key"],
      watchmodeApiKey: "wm-key",
      countries: ["AU"],
      serviceIds: [WM_NETFLIX],
      countedTypes: ["sub"],
      ...over,
    });
    await makeConnection({ type: "SONARR" });
    sonarrSeries = [show];
    sonarrEpisodes = { 1: [1, 2, 3, 4, 5].map((n) => arrEpisode(n)) };
    watchmodeIds = { 1416: 3001 };
    // E5 aired yesterday: Watchmode lists it, with a purchase option only.
    watchmodeEpisodes = { 3001: [1, 2, 3, 4].map((n) => wmEpisode(n)).concat(wmEpisode(5, [])) };
  }

  const episode5 = () => prisma.episode.findFirstOrThrow({ where: { episodeNumber: 5 } });

  /** Pretend the last Watchmode lookup happened `ms` ago. */
  const lastLookedUp = (ms: number) =>
    prisma.mediaItem.updateMany({ data: { providerSyncedAt: new Date(Date.now() - ms) } });

  it("assumes the new episode is on its predecessor's services, flagged as an assumption", async () => {
    await setup();
    const result = await runSync();

    const ep = await episode5();
    expect(ep.onStreaming).toBe(true);
    expect(ep.streamingInferred).toBe(true);
    expect(ep.streamingUnknown).toBe(false);
    expect(ep.streamingInfo).toEqual([expect.objectContaining({ sourceId: WM_NETFLIX })]);
    expect(result.tvAssumedEpisodes).toBe(1);
    // The episodes Watchmode did confirm are not marked as assumptions.
    const confirmed = await prisma.episode.findMany({ where: { episodeNumber: { lt: 5 } } });
    expect(confirmed.every((e) => e.onStreaming && !e.streamingInferred)).toBe(true);
  });

  it("makes no assumption when the setting is off", async () => {
    await setup({ assumeNewEpisodesStream: false });
    await runSync();

    const ep = await episode5();
    expect(ep.onStreaming).toBe(false);
    expect(ep.streamingInferred).toBe(false);
    // Watchmode did answer for it, so this is a confident negative as before.
    expect(ep.streamingUnknown).toBe(false);
  });

  it("makes no assumption when the previous episode is not on the user's services", async () => {
    await setup();
    watchmodeEpisodes = {
      3001: [1, 2, 3].map((n) => wmEpisode(n)).concat(wmEpisode(4, []), wmEpisode(5, [])),
    };
    await runSync();

    expect((await episode5()).onStreaming).toBe(false);
  });

  it("lets the assumption lapse once the episode is more than a week old", async () => {
    await setup();
    sonarrEpisodes = { 1: [1, 2, 3, 4].map((n) => arrEpisode(n, 40 - n * 7)).concat(arrEpisode(5, 8)) };
    await runSync();

    const ep = await episode5();
    expect(ep.onStreaming).toBe(false);
    expect(ep.streamingInferred).toBe(false);
  });

  it("re-asks Watchmode a day later instead of waiting out the cache window", async () => {
    await setup();
    await runSync();
    expect(watchmodeEpisodeCalls).toEqual([3001]);

    // Straight away: already asked since E5 aired, so the cache answers — and
    // the assumption is worked out again rather than carried as a Watchmode
    // answer.
    let result = await runSync();
    expect(watchmodeEpisodeCalls).toEqual([3001]);
    expect(result.tvSkipped).toBe(1);
    expect((await episode5()).streamingInferred).toBe(true);

    // A day on, well inside the 7-day window, Watchmode has caught up.
    await lastLookedUp(DAY + 60_000);
    watchmodeEpisodes = { 3001: [1, 2, 3, 4, 5].map((n) => wmEpisode(n)) };
    result = await runSync();
    expect(watchmodeEpisodeCalls).toEqual([3001, 3001]);
    expect(result.tvNewEpisodeRechecks).toBe(1);

    const ep = await episode5();
    expect(ep.onStreaming).toBe(true);
    expect(ep.streamingInferred).toBe(false);

    // Confirmed now, so nothing is awaiting and the cache window applies again.
    await lastLookedUp(DAY + 60_000);
    await runSync();
    expect(watchmodeEpisodeCalls).toEqual([3001, 3001]);
  });

  it("re-asks once for an episode that aired after the last lookup", async () => {
    await setup();
    // Looked up before E5 aired, when Watchmode had nothing on it at all.
    sonarrEpisodes = { 1: [1, 2, 3, 4].map((n) => arrEpisode(n)) };
    watchmodeEpisodes = { 3001: [1, 2, 3, 4].map((n) => wmEpisode(n)) };
    await runSync();
    await lastLookedUp(2 * DAY);

    sonarrEpisodes = { 1: [1, 2, 3, 4, 5].map((n) => arrEpisode(n)) };
    await runSync();
    expect(watchmodeEpisodeCalls).toEqual([3001, 3001]);
  });

  it("assumes the rest of a season, unaired episodes included, once its settled episodes are all on streaming", async () => {
    await setup();
    // E5 aired yesterday (Watchmode lists it with no matching source), E6 airs
    // in six days and E7 has no date yet. E1–E4 are older than the 7-day
    // window and all confirmed.
    sonarrEpisodes = {
      1: [1, 2, 3, 4, 5].map((n) => arrEpisode(n)).concat(arrEpisode(6, -6), {
        ...arrEpisode(7),
        airDateUtc: undefined as unknown as string,
      }),
    };
    const result = await runSync();

    const eps = await prisma.episode.findMany({
      where: { episodeNumber: { gte: 5 } },
      orderBy: { episodeNumber: "asc" },
    });
    expect(eps.map((e) => [e.episodeNumber, e.onStreaming, e.streamingInferred])).toEqual([
      [5, true, true],
      [6, true, true],
      [7, true, true],
    ]);
    expect(eps[1].streamingInfo).toEqual([expect.objectContaining({ sourceId: WM_NETFLIX })]);
    expect(result.tvAssumedEpisodes).toBe(3);
  });

  it("assumes nothing for the season when a settled episode is not on the user's services", async () => {
    await setup();
    sonarrEpisodes = { 1: [1, 2, 3, 4, 5].map((n) => arrEpisode(n)).concat(arrEpisode(6, -6)) };
    watchmodeEpisodes = {
      3001: [wmEpisode(1), wmEpisode(2, []), wmEpisode(3), wmEpisode(4), wmEpisode(5, [])],
    };
    await runSync();

    const eps = await prisma.episode.findMany({
      where: { episodeNumber: { gte: 5 } },
      orderBy: { episodeNumber: "asc" },
    });
    // E5 still qualifies on its own through E4; the unaired E6 does not.
    expect(eps.map((e) => [e.episodeNumber, e.streamingInferred])).toEqual([
      [5, true],
      [6, false],
    ]);
  });

  it("measures 'newly aired' by the Watchmode cache window", async () => {
    await setup({ watchmodeCacheDays: 14 });
    // E5 aired ten days ago: past a 7-day window, inside a 14-day one.
    sonarrEpisodes = { 1: [1, 2, 3, 4].map((n) => arrEpisode(n, 40 - n * 7)).concat(arrEpisode(5, 10)) };
    await runSync();

    expect((await episode5()).streamingInferred).toBe(true);
  });

  it("serves the series from cache as before when re-checking is off", async () => {
    await setup({ recheckNewEpisodes: false });
    await runSync();
    await lastLookedUp(DAY + 60_000);
    await runSync();
    expect(watchmodeEpisodeCalls).toEqual([3001]);
  });
});

describe("runSync — a library it could not read", () => {
  it("fails the connection when tags cannot be read, leaving ss-skip titles as they were", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, skipped: true });
    radarrMovies = [movie(1, { tags: [1] })];
    tmdbAvailability = { 1001: onNetflix };
    tagsFail = true;

    const result = await runSync();
    expect(result.failedConnections).toEqual([
      { id: conn.id, name: conn.name, error: expect.stringContaining("tags unavailable") },
    ]);
    // Read as untagged, it would have been looked up and handed to the sweep.
    expect(tmdbCalls).toEqual([]);
    expect((await prisma.mediaItem.findFirstOrThrow()).skipped).toBe(true);
  });
});

describe("runSync — changing the streaming services", () => {
  const row = () => prisma.mediaItem.findFirstOrThrow();

  it("asks again at once, and does not call the user's own change a licensing gap", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    tmdbAvailability = { 1001: onNetflix };
    await runSync();
    expect(tmdbCalls).toHaveLength(1);

    await makeSettings({ tmdbProviderIds: [999] });
    await runSync();
    expect(tmdbCalls).toHaveLength(2);
    expect(await row()).toMatchObject({ onStreaming: false, lastAnswer: false, answerChangedAt: null });

    await runSync();
    expect(tmdbCalls).toHaveLength(2);
  });

  it("costs nothing when the selection is only reordered", async () => {
    await radarrSettings();
    await makeSettings({ tmdbProviderIds: [NETFLIX, 9] });
    await makeConnection();
    radarrMovies = [movie(1)];
    await runSync();
    await makeSettings({ tmdbProviderIds: [9, NETFLIX] });
    await runSync();
    expect(tmdbCalls).toHaveLength(1);
  });

  it("trusts a row from before the settings were recorded until it expires", async () => {
    await radarrSettings();
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, tmdbId: 1001, providerSyncedAt: new Date() });
    radarrMovies = [movie(1)];
    await runSync();
    expect(tmdbCalls).toEqual([]);
  });

  it("applies to TV, whose cache is the long one", async () => {
    await watchmodeMovieSettings();
    await makeConnection({ type: "SONARR" });
    sonarrSeries = [{ id: 1, title: "Show", monitored: true, tmdbId: 5, tags: [], images: [] }];
    sonarrEpisodes = {
      1: [{ id: 11, seriesId: 1, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, airDateUtc: "2020-01-01T00:00:00Z" }],
    };
    watchmodeIds = { 5: 50 };
    watchmodeEpisodes = { 50: [{ season_number: 1, episode_number: 1, sources: wmOnNetflix }] };
    await runSync();
    await runSync();
    expect(watchmodeEpisodeCalls).toHaveLength(1);

    await makeSettings({ serviceIds: [999] });
    await runSync();
    expect(watchmodeEpisodeCalls).toHaveLength(2);
    expect((await prisma.episode.findFirstOrThrow()).onStreaming).toBe(false);
  });
});

describe("runSync — when an answer last changed", () => {
  /** Expire the cache so the next sync asks again. */
  const expire = () => prisma.mediaItem.updateMany({ data: { providerSyncedAt: new Date(0) } });

  it("records a flip, and carries it through an outage", async () => {
    await radarrSettings();
    await makeConnection();
    radarrMovies = [movie(1)];
    tmdbAvailability = { 1001: onNetflix };
    await runSync();
    const row = () => prisma.mediaItem.findFirstOrThrow();
    expect(await row()).toMatchObject({ lastAnswer: true, answerChangedAt: null });

    tmdbAvailability = {};
    await expire();
    await runSync();
    const flipped = (await row()).answerChangedAt;
    expect(flipped).not.toBeNull();

    tmdbAvailability = { 1001: "error" };
    await expire();
    await runSync();
    tmdbAvailability = {};
    await runSync();
    expect(await row()).toMatchObject({ lastAnswer: false, answerChangedAt: flipped });
  });

  it("survives the episode rows being replaced", async () => {
    await watchmodeMovieSettings();
    await makeConnection({ type: "SONARR" });
    sonarrSeries = [{ id: 1, title: "Show", monitored: true, tmdbId: 5, tags: [], images: [] }];
    sonarrEpisodes = {
      1: [{ id: 11, seriesId: 1, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, airDateUtc: "2020-01-01T00:00:00Z" }],
    };
    watchmodeIds = { 5: 50 };
    const episodes = (sources: unknown[]) => [{ season_number: 1, episode_number: 1, sources }];
    watchmodeEpisodes = { 50: episodes(wmOnNetflix) };
    await runSync();
    watchmodeEpisodes = { 50: episodes([]) };
    await expire();
    await runSync();
    const ep = () => prisma.episode.findFirstOrThrow();
    const flipped = (await ep()).answerChangedAt;
    expect(flipped).not.toBeNull();
    // Once from cache, once looked up afresh.
    await runSync();
    await expire();
    await runSync();
    expect((await ep()).answerChangedAt).toEqual(flipped);
  });
});

it("carries an episode's place in the search queue through a sync", async () => {
  await watchmodeMovieSettings();
  await makeConnection({ type: "SONARR" });
  sonarrSeries = [{ id: 1, title: "Show", monitored: true, tmdbId: 5, tags: [], images: [] }];
  sonarrEpisodes = {
    1: [{ id: 11, seriesId: 1, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: false, airDateUtc: "2020-01-01T00:00:00Z" }],
  };
  await runSync();
  const lastSearchedAt = new Date("2026-01-01T00:00:00Z");
  await prisma.episode.updateMany({ data: { lastSearchedAt, searchFirst: true } });
  await runSync();
  // The rows are replaced on every sync; losing this would restart the queue.
  expect(await prisma.episode.findFirstOrThrow()).toMatchObject({ lastSearchedAt, searchFirst: true });
});
