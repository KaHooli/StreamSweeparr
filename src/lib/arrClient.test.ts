import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The *arr clients are thin, but "thin" is where the damage lives: the sweep
 * deletes files through them. These tests pin the wire format — method, path,
 * body — because a silently wrong request either does nothing or does something
 * to the wrong title.
 */

interface Captured {
  url: string;
  init: RequestInit;
}

const calls: Captured[] = [];
let respond: (url: string, init: RequestInit) => Response;

vi.mock("./safeFetch", () => ({
  safeFetch: async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return respond(url, init);
  },
}));

import {
  SonarrClient,
  RadarrClient,
  SeerrClient,
  ArrError,
  isCancellableQueueItem,
  posterFromImages,
} from "./arr";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  calls.length = 0;
  respond = () => json([]);
});

/** The single request made, failing loudly if there wasn't exactly one. */
function only(): Captured {
  expect(calls).toHaveLength(1);
  return calls[0];
}

const body = (c: Captured) => JSON.parse(String(c.init.body));

describe("arrFetch plumbing", () => {
  it("sends the API key and JSON headers", async () => {
    await new SonarrClient("http://sonarr:8989", "abc123").getSeries();
    const headers = only().init.headers as Record<string, string>;
    expect(headers["X-Api-Key"]).toBe("abc123");
    expect(headers.Accept).toBe("application/json");
  });

  it("strips trailing slashes from the base URL", async () => {
    await new SonarrClient("http://sonarr:8989///", "k").getSeries();
    expect(only().url).toBe("http://sonarr:8989/api/v3/series");
  });

  it("reports an authentication failure distinctly", async () => {
    respond = () => json({ error: "nope" }, 401);
    await expect(new RadarrClient("http://radarr:7878", "bad").getMovies()).rejects.toMatchObject({
      name: "ArrError",
      status: 401,
    });
  });

  it("surfaces the response body on other failures", async () => {
    respond = () => new Response("upstream exploded", { status: 500 });
    const err = await new RadarrClient("http://radarr:7878", "k")
      .getMovies()
      .catch((e) => e as ArrError);
    expect(err).toBeInstanceOf(ArrError);
    expect((err as ArrError).status).toBe(500);
    expect((err as ArrError).message).toContain("upstream exploded");
  });

  it("treats 204 as an empty success", async () => {
    respond = () => new Response(null, { status: 204 });
    await expect(
      new SonarrClient("http://sonarr:8989", "k").deleteEpisodeFile(5)
    ).resolves.toBeUndefined();
  });
});

describe("SonarrClient", () => {
  const client = () => new SonarrClient("http://sonarr:8989", "k");

  it("requests episodes for one series without the file payload", async () => {
    await client().getEpisodes(42);
    expect(only().url).toBe("http://sonarr:8989/api/v3/episode?seriesId=42&includeEpisodeFile=false");
  });

  it("toggles monitoring in bulk", async () => {
    await client().setEpisodeMonitored([1, 2, 3], false);
    const c = only();
    expect(c.init.method).toBe("PUT");
    expect(c.url).toBe("http://sonarr:8989/api/v3/episode/monitor");
    expect(body(c)).toEqual({ episodeIds: [1, 2, 3], monitored: false });
  });

  it("deletes episode files in one bulk request", async () => {
    await client().deleteEpisodeFiles([7, 8, 9]);
    const c = only();
    expect(c.init.method).toBe("DELETE");
    expect(c.url).toBe("http://sonarr:8989/api/v3/episodefile/bulk");
    expect(body(c)).toEqual({ episodeFileIds: [7, 8, 9] });
  });

  it("issues an episode search command", async () => {
    await client().searchEpisodes([4, 5]);
    const c = only();
    expect(c.init.method).toBe("POST");
    expect(body(c)).toEqual({ name: "EpisodeSearch", episodeIds: [4, 5] });
  });

  it("issues a season search command", async () => {
    await client().searchSeason(12, 3);
    const c = only();
    expect(c.init.method).toBe("POST");
    expect(body(c)).toEqual({ name: "SeasonSearch", seriesId: 12, seasonNumber: 3 });
  });

  it("makes no request for an empty id list", async () => {
    await client().setEpisodeMonitored([], true);
    await client().deleteEpisodeFiles([]);
    await client().searchEpisodes([]);
    expect(calls).toHaveLength(0);
  });

  it("writes season monitoring by putting the whole series resource back", async () => {
    // Sonarr keeps `seasons[]` on the series, and a PUT that dropped any other
    // field would quietly reset it — so the resource goes back as it came.
    const series = {
      id: 12,
      title: "Severance",
      monitored: true,
      seasons: [
        { seasonNumber: 1, monitored: false },
        { seasonNumber: 2, monitored: true },
      ],
    };
    await client().updateSeries(series);
    const c = only();
    expect(c.init.method).toBe("PUT");
    expect(c.url).toBe("http://sonarr:8989/api/v3/series/12");
    expect(body(c)).toEqual(series);
  });
});

describe("RadarrClient", () => {
  const client = () => new RadarrClient("http://radarr:7878", "k");

  it("toggles monitoring through the editor endpoint, not per movie", async () => {
    await client().setMoviesMonitored([11, 12], false);
    const c = only();
    expect(c.init.method).toBe("PUT");
    expect(c.url).toBe("http://radarr:7878/api/v3/movie/editor");
    expect(body(c)).toEqual({ movieIds: [11, 12], monitored: false });
  });

  it("deletes movie files in one bulk request", async () => {
    await client().deleteMovieFiles([21, 22]);
    const c = only();
    expect(c.init.method).toBe("DELETE");
    expect(c.url).toBe("http://radarr:7878/api/v3/moviefile/bulk");
    expect(body(c)).toEqual({ movieFileIds: [21, 22] });
  });

  it("keeps files and adds no exclusion when removing a movie by default", async () => {
    await client().deleteMovie(33);
    const c = only();
    expect(c.init.method).toBe("DELETE");
    expect(c.url).toContain("deleteFiles=false");
    expect(c.url).toContain("addImportExclusion=false");
  });

  it("passes through explicit removal options", async () => {
    await client().deleteMovie(33, { deleteFiles: true, addImportExclusion: true });
    expect(only().url).toContain("deleteFiles=true&addImportExclusion=true");
  });

  it("round-trips the full resource for a single-movie monitor change", async () => {
    respond = (url, init) =>
      init.method === "PUT" ? json({}) : json({ id: 33, title: "X", monitored: true });
    await client().setMovieMonitored(33, false);
    expect(calls).toHaveLength(2);
    expect(calls[0].init.method).toBeUndefined(); // the GET
    expect(calls[1].init.method).toBe("PUT");
    expect(body(calls[1]).monitored).toBe(false);
  });

  it("makes no request for an empty id list", async () => {
    await client().setMoviesMonitored([], true);
    await client().deleteMovieFiles([]);
    await client().searchMovies([]);
    expect(calls).toHaveLength(0);
  });
});

/** A one-page queue response, as both apps' paging envelope shapes it. */
const queuePage = (records: unknown[], totalRecords = records.length) =>
  json({ page: 1, pageSize: 1000, totalRecords, records });

describe("download queue", () => {
  it("asks for a page big enough not to silently truncate the queue", () => {
    // The endpoint's own default is 10. Inheriting it would walk a tenth of a
    // busy queue and look like it had walked all of it.
    respond = () => queuePage([]);
    return new SonarrClient("http://sonarr:8989", "k").getQueue().then(() => {
      expect(only().url).toContain("pageSize=1000");
      expect(only().url).toContain("page=1");
    });
  });

  it("pages until it has every record", async () => {
    const page = (n: number) =>
      json({ page: n, pageSize: 1000, totalRecords: 3, records: [{ id: n }] });
    let n = 0;
    respond = () => page(++n);
    const rows = await new SonarrClient("http://sonarr:8989", "k").getQueue();
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(3);
  });

  it("stops on a short page rather than looping", async () => {
    respond = () => json({ page: 1, pageSize: 1000, totalRecords: 999, records: [] });
    const rows = await new RadarrClient("http://radarr:7878", "k").getQueue();
    expect(rows).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("scopes the read to the titles a targeted sweep is about", async () => {
    respond = () => queuePage([]);
    await new SonarrClient("http://sonarr:8989", "k").getQueue([5, 9]);
    expect(only().url).toContain("seriesIds=5&seriesIds=9");

    calls.length = 0;
    await new RadarrClient("http://radarr:7878", "k").getQueue([12]);
    expect(only().url).toContain("movieIds=12");
  });

  it("removes queue records in one bulk request", async () => {
    respond = () => new Response(null, { status: 204 });
    await new SonarrClient("http://sonarr:8989", "k").removeFromQueue([4, 5], true);
    const c = only();
    expect(c.init.method).toBe("DELETE");
    expect(c.url).toContain("/api/v3/queue/bulk?");
    expect(body(c)).toEqual({ ids: [4, 5] });
  });

  it("removes the download from the client, without blocklisting or redownloading", () => {
    // All three are stated rather than inherited: blocklisting would bar the
    // release for good, and a redownload would undo the cancellation outright.
    respond = () => new Response(null, { status: 204 });
    return new RadarrClient("http://radarr:7878", "k").removeFromQueue([1], true).then(() => {
      const url = new URL(only().url);
      expect(url.searchParams.get("removeFromClient")).toBe("true");
      expect(url.searchParams.get("blocklist")).toBe("false");
      expect(url.searchParams.get("skipRedownload")).toBe("true");
    });
  });

  it("makes no request for an empty id list", async () => {
    await new SonarrClient("http://sonarr:8989", "k").removeFromQueue([], true);
    await new RadarrClient("http://radarr:7878", "k").removeFromQueue([], true);
    expect(calls).toHaveLength(0);
  });

  it("allows far longer than the default for a removal to come back", async () => {
    // The *arr loops the ids serially, calling the download client once per
    // download. The request's duration is that work, not the *arr's own
    // responsiveness, and under the 15s default every batch timed out.
    respond = () => new Response(null, { status: 204 });
    for (const client of [
      new SonarrClient("http://sonarr:8989", "k"),
      new RadarrClient("http://radarr:7878", "k"),
    ]) {
      calls.length = 0;
      await client.removeFromQueue([1], true);
      const timeoutMs = (only().init as { timeoutMs?: number }).timeoutMs;
      expect(timeoutMs).toBeGreaterThan(15_000);
    }
  });

  it("leaves every other request on the default timeout", async () => {
    // The long timeout is for the one endpoint that earns it; a slow Sonarr
    // should still fail fast everywhere else.
    await new SonarrClient("http://sonarr:8989", "k").getSeries();
    expect((only().init as { timeoutMs?: number }).timeoutMs).toBeUndefined();
  });
});

describe("isCancellableQueueItem", () => {
  it("cancels what is still on its way in", () => {
    expect(isCancellableQueueItem({ id: 1, trackedDownloadState: "downloading" })).toBe(true);
  });

  it("leaves anything past the download alone", () => {
    // The bytes are on disk by this point, so removing the row races the import.
    for (const state of ["importPending", "importing", "imported", "importBlocked"]) {
      expect(isCancellableQueueItem({ id: 1, trackedDownloadState: state })).toBe(false);
    }
  });

  it("leaves stuck and ignored rows to the admin looking at them", () => {
    for (const state of ["failed", "failedPending", "ignored"]) {
      expect(isCancellableQueueItem({ id: 1, trackedDownloadState: state })).toBe(false);
    }
  });

  it("falls back to status on an *arr that does not send the state", () => {
    expect(isCancellableQueueItem({ id: 1, status: "queued" })).toBe(true);
    expect(isCancellableQueueItem({ id: 1, status: "paused" })).toBe(true);
    expect(isCancellableQueueItem({ id: 1, status: "completed" })).toBe(false);
  });
});

describe("SeerrClient", () => {
  it("builds instance URLs from host, port, scheme and base path", async () => {
    respond = () =>
      json([
        { id: 1, name: "Main", hostname: "sonarr.lan", port: 8989, apiKey: "s1" },
        {
          id: 2,
          name: "Secure",
          hostname: "sonarr2.lan",
          port: 443,
          apiKey: "s2",
          useSsl: true,
          baseUrl: "/sonarr",
        },
      ]);
    const found = await new SeerrClient("http://seerr:5055/", "k").getSonarr();
    expect(found).toEqual([
      { name: "Main", baseUrl: "http://sonarr.lan:8989", apiKey: "s1" },
      { name: "Secure", baseUrl: "https://sonarr2.lan:443/sonarr", apiKey: "s2" },
    ]);
    expect(only().url).toBe("http://seerr:5055/api/v1/settings/sonarr");
  });
});

describe("posterFromImages", () => {
  it("prefers the remote URL of the poster", () => {
    expect(
      posterFromImages([
        { coverType: "banner", remoteUrl: "http://b" },
        { coverType: "poster", remoteUrl: "http://p", url: "/local" },
      ])
    ).toBe("http://p");
  });

  it("falls back to the local URL, then to null", () => {
    expect(posterFromImages([{ coverType: "poster", url: "/local" }])).toBe("/local");
    expect(posterFromImages([{ coverType: "fanart", url: "/f" }])).toBeNull();
    expect(posterFromImages(undefined)).toBeNull();
  });
});

describe("setSkipTag", () => {
  const cases = [
    { app: "Sonarr", client: new SonarrClient("http://a", "k"), path: "/api/v3/series/editor", ids: "seriesIds" },
    { app: "Radarr", client: new RadarrClient("http://a", "k"), path: "/api/v3/movie/editor", ids: "movieIds" },
  ];

  it.each(cases)("$app: adds the existing tag without replacing the others", async ({ client, path, ids }) => {
    respond = (url) => json(url.endsWith("/tag") ? [{ id: 4, label: "SS-Skip" }] : []);
    await client.setSkipTag(12, true);
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(`http://a${path}`);
    expect(calls[1].init.method).toBe("PUT");
    // `applyTags` is load-bearing: left out, the editor replaces every tag.
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ [ids]: [12], tags: [4], applyTags: "add" });
  });

  it.each(cases)("$app: creates the tag on an instance without it", async ({ client }) => {
    respond = (_url, init) => json(init.method === "POST" ? { id: 9, label: "ss-skip" } : []);
    await client.setSkipTag(12, false);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ label: "ss-skip" });
    expect(JSON.parse(String(calls[2].init.body))).toMatchObject({ tags: [9], applyTags: "remove" });
  });
});
