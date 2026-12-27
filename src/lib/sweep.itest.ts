import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

/**
 * Sweep against a real database, with only the *arr HTTP layer stubbed.
 *
 * `planItem` is unit-tested exhaustively elsewhere; what is exercised here is
 * everything downstream of the decision — the batching, the DB writes that keep
 * the snapshot honest, and the error isolation that decides whether one bad
 * title costs you the rest of the library.
 */

interface ArrCall {
  client: "sonarr" | "radarr";
  method: string;
  args: unknown[];
}

const arrCalls: ArrCall[] = [];
/** Methods set here throw when called, to simulate a failing instance. */
const failing = new Set<string>();
/**
 * Methods here throw for their first N calls and succeed after, for the batched
 * steps where what matters is what the run does with a *partial* failure.
 */
const failTimes = new Map<string, number>();
/**
 * Methods parked here block until the test releases them. A sweep body runs
 * detached and a test-sized library is swept in milliseconds, so holding one
 * *arr call open is the only way to catch a run in flight — which is what
 * asking it to stop mid-run requires.
 */
const held = new Map<string, Promise<void>>();
/**
 * The download queue each client reports, keyed by client. Tests that care put
 * rows here; everything else gets an empty queue, which is also what a sweep
 * with cancellation switched off must never even ask for.
 */
const arrQueue = new Map<"sonarr" | "radarr", unknown[]>();

/** The series resource `getSeriesById` reports back. */
interface MockSeries {
  id: number;
  monitored: boolean;
  status: string;
  seasons: { seasonNumber: number; monitored: boolean }[];
}

/**
 * What `getSeriesById` reports, keyed by Sonarr series id. The series flag, its
 * status and season monitoring all live on this one resource, so these tests
 * need a Sonarr with an opinion about it rather than the blanket `undefined`
 * everything else gets.
 */
const sonarrSeries = new Map<number, MockSeries>();

/** A series nothing has been said about: monitored, still running, no seasons. */
const defaultSeries = (id: number): MockSeries => ({
  id,
  monitored: true,
  status: "continuing",
  seasons: [],
});

function record(client: "sonarr" | "radarr", method: string, result?: (args: unknown[]) => unknown) {
  return async (...args: unknown[]) => {
    arrCalls.push({ client, method, args });
    const hold = held.get(`${client}.${method}`);
    if (hold) await hold;
    if (failing.has(`${client}.${method}`)) throw new Error(`${method} failed`);
    const remaining = failTimes.get(`${client}.${method}`) ?? 0;
    if (remaining > 0) {
      failTimes.set(`${client}.${method}`, remaining - 1);
      throw new Error(`${method} failed`);
    }
    return result ? result(args) : undefined;
  };
}

vi.mock("./arr", async (importActual) => ({
  // Only the HTTP clients are stubbed. The queue state rules come through
  // untouched, so a copy of them here cannot drift out of step with the ones
  // the sweep actually runs.
  isCancellableQueueItem: (await importActual<typeof import("./arr")>())
    .isCancellableQueueItem,
  RadarrClient: class {
    getMovie = record("radarr", "getMovie");
    setMoviesMonitored = record("radarr", "setMoviesMonitored");
    deleteMovieFiles = record("radarr", "deleteMovieFiles");
    deleteMovieFile = record("radarr", "deleteMovieFile");
    deleteMovie = record("radarr", "deleteMovie");
    searchMovies = record("radarr", "searchMovies");
    getQueue = record("radarr", "getQueue", () => arrQueue.get("radarr") ?? []);
    removeFromQueue = record("radarr", "removeFromQueue");
  },
  SonarrClient: class {
    setEpisodeMonitored = record("sonarr", "setEpisodeMonitored");
    deleteEpisodeFiles = record("sonarr", "deleteEpisodeFiles");
    searchEpisodes = record("sonarr", "searchEpisodes");
    searchSeason = record("sonarr", "searchSeason");
    getSeriesById = record("sonarr", "getSeriesById", ([id]) =>
      sonarrSeries.get(id as number) ?? defaultSeries(id as number)
    );
    updateSeries = record("sonarr", "updateSeries");
    getQueue = record("sonarr", "getQueue", () => arrQueue.get("sonarr") ?? []);
    removeFromQueue = record("sonarr", "removeFromQueue");
    getEpisodeFiles = record("sonarr", "getEpisodeFiles", () => episodeFiles);
  },
}));

/** Sizes `getEpisodeFiles` reports. */
let episodeFiles: { id: number; size: number }[] = [];

/** What sync says it could not refresh. */
let failedConnections: { id: number; name: string; error: string }[] = [];
let unrefreshedTitles: { connectionId: number; arrId: number }[] = [];

/** How the sweep asked sync to scope itself, for the targeted-sweep tests. */
const syncOptions: unknown[] = [];

// The sweep syncs first; that path has its own tests, so stub it out here.
vi.mock("./sync", () => ({
  runSync: async (_progress: unknown, options: unknown) => (syncOptions.push(options), {
    connections: 1,
    movies: 0,
    series: 0,
    onStreamingMovies: 0,
    onStreamingSeries: 0,
    tvProviderCalls: 0,
    tvSkipped: 0,
    tvNewEpisodeRechecks: 0,
    tvAssumedEpisodes: 0,
    movieProviderCalls: 0,
    movieSkipped: 0,
    tvLinkCalls: 0,
    tvMissingLinks: 0,
    taggedSkipped: 0,
    tmdbMissingMovies: 0,
    failedConnections,
    unrefreshedTitles,
    errors: [],
  }),
}));

import { prisma } from "@/lib/db";
import { runSweep, runTargetedSweep, type SweepTarget } from "@/lib/sweep";
import { requestRunAbort, ABORT_POLL_MS } from "@/lib/jobs";
import {
  resetDatabase,
  makeSettings,
  makeConnection,
  makeMediaItem,
  makeEpisode,
  waitFor,
} from "@/test/dbHelpers";

beforeEach(async () => {
  await resetDatabase();
  arrCalls.length = 0;
  syncOptions.length = 0;
  failing.clear();
  failTimes.clear();
  held.clear();
  sonarrSeries.clear();
  arrQueue.clear();
  episodeFiles = [];
  failedConnections = [];
  unrefreshedTitles = [];
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** Wait for a detached run body to settle, then read the row back. */
async function awaitRun(id: number) {
  await waitFor(async () => {
    const run = await prisma.runLog.findUnique({ where: { id } });
    return !!run && run.status !== "RUNNING";
  });
  return prisma.runLog.findUniqueOrThrow({ where: { id } });
}

/** Kick off a sweep and wait for the detached body to settle. */
async function sweepAndWait() {
  return awaitRun(await runSweep());
}

/** Kick off a targeted sweep (the webhook path) and wait for it. */
async function targetedSweepAndWait(targets: SweepTarget[]) {
  return awaitRun(await runTargetedSweep(targets));
}

const callsTo = (method: string) => arrCalls.filter((c) => c.method === method);

describe("cancelling downloads in progress", () => {
  /** A Radarr queue row for `movieId`, downloading unless told otherwise. */
  const movieRow = (
    id: number,
    movieId: number,
    over: Record<string, unknown> = {}
  ) => ({ id, movieId, downloadId: `dl-${id}`, trackedDownloadState: "downloading", ...over });

  it("never asks for the queue while the setting is off", async () => {
    // The read is a real request to a real Sonarr/Radarr; an install that has
    // not opted in should not pay for it on every sweep.
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(callsTo("getQueue")).toHaveLength(0);
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(0);
  });

  it("cancels the download of a movie it unmonitors, after the unmonitor lands", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true, hasFile: false });
    arrQueue.set("radarr", [movieRow(50, 1)]);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(run.cancelledDownloads).toBe(1);

    const removals = callsTo("removeFromQueue");
    expect(removals).toHaveLength(1);
    // removeFromClient: the whole point — the download itself goes, not just
    // Radarr's row for it.
    expect(removals[0].args).toEqual([[50], true]);

    // Order is load-bearing: Radarr decides whether to hunt for a replacement
    // from the monitored flag as it stands when the row disappears.
    const order = arrCalls.map((c) => c.method);
    expect(order.indexOf("setMoviesMonitored")).toBeLessThan(order.indexOf("removeFromQueue"));
  });

  it("leaves the queue alone in a dry-run but says what it would cancel", async () => {
    await makeSettings({ applyChanges: false, searchAtEnd: false, cancelQueuedDownloads: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, title: "Grabbed", monitored: true, onStreaming: true });
    arrQueue.set("radarr", [movieRow(50, 1)]);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(1);
    const log = (run.log as { msg: string }[]).map((l) => l.msg).join("\n");
    expect(log).toContain('Would cancel the download of "Grabbed"');
  });

  it("does not cancel a download for a title it is not unmonitoring", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false, cancelQueuedDownloads: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: false });
    arrQueue.set("radarr", [movieRow(50, 1)]);

    const run = await sweepAndWait();
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(0);
  });

  it("leaves a download that has finished and is importing", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false, cancelQueuedDownloads: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });
    arrQueue.set("radarr", [movieRow(50, 1, { trackedDownloadState: "importing" })]);

    const run = await sweepAndWait();
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(0);
  });

  it("cancels a season pack only when every episode on it is unmonitored", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 11, episodeNumber: 1, monitored: true, onStreaming: true });
    await makeEpisode(show.id, { arrEpisodeId: 12, episodeNumber: 2, monitored: true, onStreaming: true });
    // Not on streaming, so it survives the sweep — and the pack survives with it.
    await makeEpisode(show.id, { arrEpisodeId: 13, episodeNumber: 3, monitored: true, onStreaming: false });
    arrQueue.set("sonarr", [
      { id: 60, episodeId: 11, downloadId: "pack", trackedDownloadState: "downloading" },
      { id: 61, episodeId: 12, downloadId: "pack", trackedDownloadState: "downloading" },
      { id: 62, episodeId: 13, downloadId: "pack", trackedDownloadState: "downloading" },
    ]);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(run.unmonitoredEps).toBe(2);
    // Cancelling would take episode 3 with it.
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(0);
  });

  it("cancels a pack whose every episode is on streaming, in one request", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 11, episodeNumber: 1, monitored: true, onStreaming: true });
    await makeEpisode(show.id, { arrEpisodeId: 12, episodeNumber: 2, monitored: true, onStreaming: true });
    arrQueue.set("sonarr", [
      { id: 60, episodeId: 11, downloadId: "pack", trackedDownloadState: "downloading" },
      { id: 61, episodeId: 12, downloadId: "pack", trackedDownloadState: "downloading" },
    ]);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    const removals = callsTo("removeFromQueue");
    expect(removals).toHaveLength(1);
    expect(removals[0].args).toEqual([[60, 61], true]);
    // One download, not two rows: the count is what a person would call it.
    expect(run.cancelledDownloads).toBe(1);
  });

  it("cancels downloads for the whole unmonitored back-catalogue with purge on", async () => {
    // The pairing: purging files while the download client keeps filling the
    // library back up empties it on paper only.
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      purgeUnmonitoredFiles: true,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    // Already unmonitored, downloading, nothing on disk yet — the case the file
    // rules structurally cannot reach.
    await makeMediaItem(conn.id, {
      arrId: 1,
      title: "Old Grab",
      monitored: false,
      onStreaming: true,
      hasFile: false,
      movieFileId: null,
    });
    arrQueue.set("radarr", [movieRow(50, 1)]);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(run.unmonitoredMovies).toBe(0);
    expect(run.cancelledDownloads).toBe(1);
    expect(callsTo("removeFromQueue")[0].args).toEqual([[50], true]);
    const log = (run.log as { msg: string }[]).map((l) => l.msg).join("\n");
    expect(log).toContain("(unmonitored)");
  });

  it("leaves the back-catalogue downloading while purge is off", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      purgeUnmonitoredFiles: false,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: false, onStreaming: true, hasFile: false });
    arrQueue.set("radarr", [movieRow(50, 1)]);

    const run = await sweepAndWait();
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(0);
  });

  it("never cancels a download for a title that stays monitored, purge or not", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      purgeUnmonitoredFiles: true,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    // Monitored and not on streaming: exactly what the download is for.
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: false, hasFile: false });
    // Unmonitored but off streaming, so it is re-monitored and keeps its grab.
    await makeMediaItem(conn.id, { arrId: 2, monitored: false, onStreaming: false, hasFile: false });
    arrQueue.set("radarr", [movieRow(50, 1), movieRow(51, 2)]);

    const run = await sweepAndWait();
    expect(run.remonitoredMovies).toBe(1);
    expect(callsTo("removeFromQueue")).toHaveLength(0);
    expect(run.cancelledDownloads).toBe(0);
  });

  it("cancels a pack mixing this run's unmonitors with the back-catalogue", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      purgeUnmonitoredFiles: true,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, monitored: true });
    // Caught by this run…
    await makeEpisode(show.id, {
      arrEpisodeId: 11, episodeNumber: 1, monitored: true, onStreaming: true, hasFile: false,
      episodeFileId: null, streamingInfo: [{ name: "HBO Max" }],
    });
    // …and one already unmonitored, only in scope because purge is on.
    await makeEpisode(show.id, {
      arrEpisodeId: 12, episodeNumber: 2, monitored: false, onStreaming: true, hasFile: false,
      episodeFileId: null,
    });
    arrQueue.set("sonarr", [
      { id: 60, episodeId: 11, downloadId: "pack", trackedDownloadState: "downloading" },
      { id: 61, episodeId: 12, downloadId: "pack", trackedDownloadState: "downloading" },
    ]);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(callsTo("removeFromQueue")[0].args).toEqual([[60, 61], true]);
    expect(run.cancelledDownloads).toBe(1);
    // Both reasons apply to the one download, and the log says so — with the
    // service attached to the one it explains.
    const log = (run.log as { msg: string }[]).map((l) => l.msg).join("\n");
    expect(log).toContain("(unmonitored, on streaming; HBO Max)");
  });

  it("splits a large cancellation into batches the download client can answer", async () => {
    // The bug this pins: every removal is a serial download-client round trip
    // inside the *arr, so a library-wide purge sent hundreds in one request and
    // timed out, cancelling nothing.
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      purgeUnmonitoredFiles: true,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    const rows = [];
    for (let i = 1; i <= 25; i++) {
      await makeMediaItem(conn.id, {
        arrId: i, monitored: false, onStreaming: true, hasFile: false, movieFileId: null,
      });
      rows.push(movieRow(100 + i, i));
    }
    arrQueue.set("radarr", rows);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(run.cancelledDownloads).toBe(25);

    const removals = callsTo("removeFromQueue");
    expect(removals.length).toBeGreaterThan(1);
    for (const call of removals) {
      expect((call.args[0] as number[]).length).toBeLessThanOrEqual(20);
    }
    // Every download still goes, just across several requests.
    expect(removals.flatMap((c) => c.args[0] as number[])).toHaveLength(25);
  });

  it("counts only the cancellations that actually landed", async () => {
    // A run whose removals all timed out previously reported them as cancelled,
    // because the count was taken when the line was logged rather than when the
    // request came back.
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, title: "Grabbed", monitored: true, onStreaming: true });
    arrQueue.set("radarr", [movieRow(50, 1)]);
    failing.add("radarr.removeFromQueue");

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    expect(run.cancelledDownloads).toBe(0);
    // The title was still unmonitored — only the cancellation failed.
    expect(run.unmonitoredMovies).toBe(1);
    expect(run.error).toContain("cancel 1 download(s)");
  });

  it("keeps counting the rest after one batch fails", async () => {
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      purgeUnmonitoredFiles: true,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    const rows = [];
    for (let i = 1; i <= 25; i++) {
      await makeMediaItem(conn.id, {
        arrId: i, monitored: false, onStreaming: true, hasFile: false, movieFileId: null,
      });
      rows.push(movieRow(100 + i, i));
    }
    arrQueue.set("radarr", rows);
    // Fail the first batch only. One unreachable moment must not cost the run
    // the batches either side of it, nor be reported as if it had worked.
    failTimes.set("radarr.removeFromQueue", 1);

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    // 25 downloads over batches of 20: the failed first batch is not counted,
    // the second is.
    expect(run.cancelledDownloads).toBe(5);
    expect(callsTo("removeFromQueue")).toHaveLength(2);
  });

  it("reads the queue once per connection, not once per series", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false, cancelQueuedDownloads: true });
    const conn = await makeConnection({ type: "SONARR" });
    for (const arrId of [1, 2, 3]) {
      const show = await makeMediaItem(conn.id, { type: "TV", arrId, monitored: true });
      await makeEpisode(show.id, { arrEpisodeId: arrId * 10, onStreaming: true });
    }

    await sweepAndWait();
    expect(callsTo("getQueue")).toHaveLength(1);
  });

  it("scopes the queue read to the titles a targeted sweep covers", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false, cancelQueuedDownloads: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 7, monitored: true, onStreaming: true });

    await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 7, title: "Just this one" },
    ]);
    expect(callsTo("getQueue")[0].args).toEqual([[7]]);
  });

  it("still unmonitors when the queue cannot be read, and fails the run", async () => {
    // Losing the queue must not cost the sweep its actual job, but the admin
    // asked for cancellation and did not get it — that is not a clean run.
    await makeSettings({
      applyChanges: true,
      searchAtEnd: false,
      deleteFiles: false,
      cancelQueuedDownloads: true,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });
    failing.add("radarr.getQueue");

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    expect(run.unmonitoredMovies).toBe(1);
    expect(callsTo("setMoviesMonitored")).toHaveLength(1);
    expect(run.error).toContain("read download queue");
  });
});

describe("sweepRadarr", () => {
  it("unmonitors on-streaming movies in one batched request and updates the snapshot", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, title: "On Netflix", monitored: true, onStreaming: true });
    await makeMediaItem(conn.id, { arrId: 2, title: "Also On", monitored: true, onStreaming: true });

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(run.unmonitoredMovies).toBe(2);

    // One request for both titles, not one per title.
    const edits = callsTo("setMoviesMonitored");
    expect(edits).toHaveLength(1);
    expect(edits[0].args).toEqual([[1, 2], false]);
    expect(callsTo("getMovie")).toHaveLength(0);

    const rows = await prisma.mediaItem.findMany({ orderBy: { arrId: "asc" } });
    expect(rows.every((r) => !r.monitored)).toBe(true);
  });

  it("re-monitors titles that have left streaming", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 3, monitored: false, onStreaming: false });

    const run = await sweepAndWait();
    expect(run.remonitoredMovies).toBe(1);
    expect(callsTo("setMoviesMonitored")[0].args).toEqual([[3], true]);
    expect((await prisma.mediaItem.findFirstOrThrow()).monitored).toBe(true);
  });

  it("deletes files in bulk using the cached file id", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true, movieFileId: 11 });
    await makeMediaItem(conn.id, { arrId: 2, monitored: true, onStreaming: true, movieFileId: 12 });

    const run = await sweepAndWait();
    expect(run.deletedFiles).toBe(2);
    expect(callsTo("deleteMovieFiles")).toHaveLength(1);
    expect(callsTo("deleteMovieFiles")[0].args).toEqual([[11, 12]]);

    const rows = await prisma.mediaItem.findMany();
    expect(rows.every((r) => !r.hasFile && r.movieFileId === null)).toBe(true);
  });

  it("falls back to a per-movie lookup when no file id was cached", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 5, monitored: true, onStreaming: true, movieFileId: null });

    // The stub resolves undefined, so no file id is found and nothing is deleted
    // — but the sweep must not fall over.
    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(callsTo("getMovie")).toHaveLength(1);
  });

  it("removes movies whose TMDB id no longer exists, one at a time", async () => {
    await makeSettings({ applyChanges: true, removeMissingTmdbMovies: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 7, tmdbMissing: true });

    const run = await sweepAndWait();
    expect(run.removedMovies).toBe(1);
    expect(callsTo("deleteMovie")[0].args).toEqual([7]);
    expect(await prisma.mediaItem.count()).toBe(0);
  });

  it("leaves TMDB-missing movies alone when removal is disabled", async () => {
    await makeSettings({ applyChanges: true, removeMissingTmdbMovies: false, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 7, tmdbMissing: true });

    const run = await sweepAndWait();
    expect(run.removedMovies).toBe(0);
    expect(callsTo("deleteMovie")).toHaveLength(0);
    expect(await prisma.mediaItem.count()).toBe(1);
  });

  it("skips ss-skip titles entirely", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 9, monitored: true, onStreaming: true, skipped: true });

    const run = await sweepAndWait();
    expect(run.unmonitoredMovies).toBe(0);
    expect(arrCalls).toHaveLength(0);
    expect((await prisma.mediaItem.findFirstOrThrow()).monitored).toBe(true);
  });
});

describe("dry-run", () => {
  it("counts what it would do and touches neither Radarr nor the snapshot", async () => {
    await makeSettings({ applyChanges: false, deleteFiles: true, searchAtEnd: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true, movieFileId: 11 });
    // A second title, so the search count has something to report: the first is
    // on streaming and would end the sweep unmonitored, and the end-of-run
    // search only covers what is monitored and still missing a file.
    await makeMediaItem(conn.id, {
      arrId: 2,
      monitored: true,
      onStreaming: false,
      hasFile: false,
      movieFileId: null,
    });

    const run = await sweepAndWait();
    expect(run.dryRun).toBe(true);
    expect(run.unmonitoredMovies).toBe(1);
    expect(run.deletedFiles).toBe(1);
    expect(run.searchedItems).toBe(1);
    expect(arrCalls).toHaveLength(0);

    const row = await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 1 } });
    expect(row.monitored).toBe(true);
    expect(row.hasFile).toBe(true);
  });
});

describe("sweepSonarr", () => {
  it("batches episode monitoring and file deletion per series", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR", baseUrl: "http://sonarr.test:8989" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, monitored: true, onStreaming: true, episodeFileId: 901 });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, monitored: true, onStreaming: true, episodeFileId: 902 });
    await makeEpisode(show.id, { arrEpisodeId: 103, episodeNumber: 3, monitored: false, onStreaming: false, hasFile: false, episodeFileId: null });

    const run = await sweepAndWait();
    expect(run.unmonitoredEps).toBe(2);
    expect(run.remonitoredEps).toBe(1);
    expect(run.deletedFiles).toBe(2);

    expect(callsTo("setEpisodeMonitored").map((c) => c.args)).toEqual([
      [[101, 102], false],
      [[103], true],
    ]);
    expect(callsTo("deleteEpisodeFiles")).toHaveLength(1);
    expect(callsTo("deleteEpisodeFiles")[0].args).toEqual([[901, 902]]);

    const eps = await prisma.episode.findMany({ orderBy: { arrEpisodeId: "asc" } });
    expect(eps.map((e) => e.monitored)).toEqual([false, false, true]);
    expect(eps.slice(0, 2).every((e) => !e.hasFile && e.episodeFileId === null)).toBe(true);
  });

  it.each([true, false])(
    "counts a file shared by several episodes once (applyChanges: %s)",
    async (applyChanges) => {
      // Sonarr fails the whole bulk delete when an id is repeated.
      await makeSettings({ applyChanges, deleteFiles: true, searchAtEnd: false });
      const conn = await makeConnection({ type: "SONARR" });
      const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, title: "Show" });
      const files = [901, 901, 902];
      for (const [i, episodeFileId] of files.entries()) {
        await makeEpisode(show.id, {
          arrEpisodeId: 101 + i,
          episodeNumber: 1 + i,
          monitored: true,
          onStreaming: true,
          episodeFileId,
        });
      }

      const run = await sweepAndWait();
      expect(run.status).toBe("SUCCESS");
      expect(run.deletedFiles).toBe(2);
      expect(callsTo("deleteEpisodeFiles").map((c) => c.args)).toEqual(
        applyChanges ? [[[901, 902]]] : []
      );
      expect(await prisma.episode.count({ where: { hasFile: true } })).toBe(applyChanges ? 0 : 3);
    }
  );

  it("does not split a shared file across two batches", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, title: "Show" });
    // 201 episodes over 200 files, the first and last sharing one.
    for (let i = 0; i <= 200; i++) {
      await makeEpisode(show.id, {
        arrEpisodeId: 1000 + i,
        episodeNumber: 1 + i,
        monitored: true,
        onStreaming: true,
        episodeFileId: 5000 + (i % 200),
      });
    }

    const run = await sweepAndWait();
    expect(run.deletedFiles).toBe(200);
    expect(callsTo("deleteEpisodeFiles")).toHaveLength(1);
    expect(await prisma.episode.count({ where: { hasFile: true } })).toBe(0);
  });

  it("never re-monitors an episode whose streaming status is unknown", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1 });
    await makeEpisode(show.id, {
      arrEpisodeId: 201,
      monitored: false,
      onStreaming: false,
      streamingUnknown: true,
    });

    const run = await sweepAndWait();
    expect(run.remonitoredEps).toBe(0);
    // Nothing about the episode is touched. The season is still read, because
    // that decision turns on how Sonarr has the episodes monitored — a fact —
    // rather than on a streaming answer we did not get.
    expect(callsTo("setEpisodeMonitored")).toHaveLength(0);
    expect(callsTo("deleteEpisodeFiles")).toHaveLength(0);
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("purges files for a pre-existing unmonitored back-catalogue when asked", async () => {
    await makeSettings({
      applyChanges: true,
      deleteFiles: false,
      purgeUnmonitoredFiles: true,
      searchAtEnd: false,
    });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1 });
    // Unmonitored, on streaming (so it stays unmonitored), and holding a file.
    await makeEpisode(show.id, {
      arrEpisodeId: 301,
      monitored: false,
      onStreaming: true,
      episodeFileId: 950,
    });

    const run = await sweepAndWait();
    expect(run.deletedFiles).toBe(1);
    expect(callsTo("deleteEpisodeFiles")[0].args).toEqual([[950]]);
  });
});

describe("sweepSonarr — episodes assumed on streaming ahead of Watchmode", () => {
  it("handles an assumed episode like any other on streaming, file settings included", async () => {
    await makeSettings({
      applyChanges: true,
      deleteFiles: true,
      searchAtEnd: false,
    });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, title: "Grey's Anatomy" });
    await makeEpisode(show.id, {
      arrEpisodeId: 104,
      episodeNumber: 4,
      monitored: false,
      onStreaming: true,
      hasFile: false,
      episodeFileId: null,
    });
    // Sonarr grabbed E5 before the sweep got to it. With deleteFiles on, the
    // assumption clears it exactly as a Watchmode answer would.
    await makeEpisode(show.id, {
      arrEpisodeId: 105,
      episodeNumber: 5,
      monitored: true,
      onStreaming: true,
      streamingInferred: true,
      episodeFileId: 905,
    });

    const run = await sweepAndWait();
    expect(run.unmonitoredEps).toBe(1);
    expect(run.deletedFiles).toBe(1);
    expect(callsTo("setEpisodeMonitored").map((c) => c.args)).toContainEqual([[105], false]);
    expect(callsTo("deleteEpisodeFiles").map((c) => c.args)).toEqual([[[905]]]);

    const ep = await prisma.episode.findFirstOrThrow({ where: { arrEpisodeId: 105 } });
    expect(ep.monitored).toBe(false);
    expect(ep.hasFile).toBe(false);
    expect(ep.episodeFileId).toBeNull();
  });

  it("keeps an assumed episode's file when file deletion is off", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1 });
    await makeEpisode(show.id, {
      arrEpisodeId: 105,
      monitored: true,
      onStreaming: true,
      streamingInferred: true,
      episodeFileId: 905,
    });

    const run = await sweepAndWait();
    expect(run.unmonitoredEps).toBe(1);
    expect(callsTo("deleteEpisodeFiles")).toHaveLength(0);
  });
});

describe("naming the matched services in the run log", () => {
  const logOf = (run: { log: unknown }) => (run.log as { msg: string }[]).map((l) => l.msg);

  it.each([true, false])("names them for movies and episodes (applyChanges: %s)", async (applyChanges) => {
    await makeSettings({
      applyChanges,
      deleteFiles: true,
      cancelQueuedDownloads: true,
      searchAtEnd: false,
    });
    const radarr = await makeConnection({ type: "RADARR", name: "Films" });
    await makeMediaItem(radarr.id, {
      arrId: 1,
      title: "Heat",
      onStreaming: true,
      streamingInfo: [{ name: "Netflix" }, { name: "Disney+" }],
    });
    arrQueue.set("radarr", [
      { id: 50, movieId: 1, downloadId: "dl", trackedDownloadState: "downloading" },
    ]);
    const sonarr = await makeConnection({ type: "SONARR", name: "Shows" });
    const show = await makeMediaItem(sonarr.id, { type: "TV", arrId: 1, title: "Veep" });
    await makeEpisode(show.id, {
      arrEpisodeId: 11,
      episodeNumber: 1,
      episodeFileId: 901,
      onStreaming: true,
      streamingInfo: [{ name: "HBO Max" }],
    });
    await makeEpisode(show.id, {
      arrEpisodeId: 12,
      episodeNumber: 2,
      episodeFileId: 902,
      onStreaming: true,
      streamingInferred: true,
      streamingInfo: [{ name: "HBO Max" }, { name: "Binge" }],
    });

    const log = logOf(await sweepAndWait());
    const del = applyChanges ? "Delete" : "Would delete";
    const cancel = applyChanges ? "Cancel" : "Would cancel";
    expect(log).toEqual(
      expect.arrayContaining([
        '[Films] Unmonitor movie "Heat" (on streaming; Disney+, Netflix).',
        `[Films] ${del} file for "Heat" (on streaming; Disney+, Netflix).`,
        `[Films] ${cancel} the download of "Heat" and remove it from the download client ` +
          "(on streaming; Disney+, Netflix).",
        '[Shows] Unmonitor 2 episode(s) of "Veep" (on streaming; Binge, HBO Max; ' +
          "1 newly aired, assumed until Watchmode lists them).",
        // Each file names its own episode's services, not the show's.
        `[Shows] ${del} file for Veep S1E1 (on streaming; HBO Max).`,
        `[Shows] ${del} file for Veep S1E2 (on streaming; Binge, HBO Max).`,
      ])
    );
  });
});

describe("end-of-run search", () => {
  /**
   * An episode the search should want: monitored, aired, and missing its file.
   * `makeEpisode` defaults to having one, which is the state that is *not*
   * searched — a search could only find an upgrade for it.
   */
  const missing = { monitored: true, onStreaming: false, hasFile: false, episodeFileId: null };

  it("asks for a fully monitored season once instead of once per episode", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, ...missing });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, ...missing });
    await makeEpisode(show.id, { arrEpisodeId: 103, episodeNumber: 3, ...missing });

    const run = await sweepAndWait();

    expect(callsTo("searchSeason").map((c) => c.args)).toEqual([[7, 1]]);
    expect(callsTo("searchEpisodes")).toHaveLength(0);
    // Three episodes were searched — by one command, but the count is coverage.
    expect(run.searchedItems).toBe(3);
  });

  it("names the episodes instead when the season holds an unmonitored one", async () => {
    // The unmonitored episode is on streaming and its file is gone. A season
    // pack would be imported whole and put it straight back, so the season is
    // searched by id — which names exactly what may be fetched.
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, ...missing });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, ...missing });
    await makeEpisode(show.id, {
      arrEpisodeId: 103,
      episodeNumber: 3,
      monitored: false,
      onStreaming: true,
      hasFile: false,
      episodeFileId: null,
    });

    const run = await sweepAndWait();

    expect(callsTo("searchSeason")).toHaveLength(0);
    expect(callsTo("searchEpisodes").map((c) => c.args)).toEqual([[[101, 102]]]);
    expect(run.searchedItems).toBe(2);
  });

  it("leaves out episodes that already have a file", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    // Monitored and on disk: nothing to fetch, and this is most of a library.
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, monitored: true });

    const run = await sweepAndWait();

    expect(callsTo("searchSeason")).toHaveLength(0);
    expect(callsTo("searchEpisodes")).toHaveLength(0);
    expect(run.searchedItems).toBe(0);
  });

  it("searches an episode the sweep just re-monitored and had deleted before", async () => {
    // The case the search exists for: it left streaming, so it comes back
    // monitored — and the file went in an earlier sweep, so it must be fetched.
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    await makeEpisode(show.id, {
      arrEpisodeId: 101,
      episodeNumber: 1,
      monitored: false,
      onStreaming: false,
      hasFile: false,
      episodeFileId: null,
    });

    const run = await sweepAndWait();

    expect(run.remonitoredEps).toBe(1);
    expect(callsTo("searchEpisodes").map((c) => c.args)).toEqual([[[101]]]);
    expect(run.searchedItems).toBe(1);
  });

  it("leaves out movies that already have a file", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, title: "On Disk", monitored: true });
    await makeMediaItem(conn.id, {
      arrId: 2,
      title: "Wanted",
      monitored: true,
      hasFile: false,
      movieFileId: null,
    });

    const run = await sweepAndWait();

    expect(callsTo("searchMovies").map((c) => c.args)).toEqual([[[2]]]);
    expect(run.searchedItems).toBe(1);
  });

  it("never searches a skipped title, however wanted it looks", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, {
      type: "TV",
      arrId: 7,
      title: "Opted Out",
      skipped: true,
    });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, ...missing });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, ...missing });

    const run = await sweepAndWait();

    expect(arrCalls).toHaveLength(0);
    expect(run.searchedItems).toBe(0);
  });

  it("never searches episodes of a show left unmonitored by a failed reconcile", async () => {
    // reconcileSeasons would have put this series back on — it holds a
    // monitored season — but the write fails, so the show ends the sweep
    // switched off. The search must not then go and ask for its episodes.
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, {
      type: "TV",
      arrId: 7,
      title: "Switched Off",
      monitored: false,
    });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, ...missing });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, ...missing });
    sonarrSeries.set(7, {
      id: 7,
      monitored: false,
      status: "continuing",
      seasons: [{ seasonNumber: 1, monitored: true }],
    });
    failing.add("sonarr.updateSeries");

    const run = await sweepAndWait();

    expect(run.status).toBe("FAILED");
    expect((await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 7 } })).monitored).toBe(false);
    expect(callsTo("searchSeason")).toHaveLength(0);
    expect(callsTo("searchEpisodes")).toHaveLength(0);
    expect(run.searchedItems).toBe(0);
  });

  it("searches a show the sweep put back on in the same run", async () => {
    // The series flag moves before the search reads it, so a show re-monitored
    // this run is searched this run rather than waiting for the next one.
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, {
      type: "TV",
      arrId: 7,
      title: "Came Back",
      monitored: false,
    });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, ...missing });
    sonarrSeries.set(7, {
      id: 7,
      monitored: false,
      status: "ended",
      seasons: [{ seasonNumber: 1, monitored: false }],
    });

    const run = await sweepAndWait();

    // The season came back, so the series did too — and then it was searched.
    expect(callsTo("updateSeries")).toHaveLength(1);
    expect(callsTo("searchEpisodes").map((c) => c.args)).toEqual([[[101]]]);
    expect(run.searchedItems).toBe(1);
  });
});

describe("sweepSonarr — season monitoring", () => {
  const PAST = new Date("2020-01-01T00:00:00Z");
  const FUTURE = new Date("2099-01-01T00:00:00Z");

  /** A Sonarr that reports `seasons` as monitored for series `arrId`. */
  const sonarrHasSeasons = (arrId: number, ...seasons: number[]) =>
    sonarrSeries.set(arrId, {
      ...defaultSeries(arrId),
      seasons: seasons.map((seasonNumber) => ({ seasonNumber, monitored: true })),
    });

  /** The same, with the seasons already unmonitored — the on-write's starting point. */
  const sonarrHasOffSeasons = (arrId: number, ...seasons: number[]) =>
    sonarrSeries.set(arrId, {
      ...defaultSeries(arrId),
      seasons: seasons.map((seasonNumber) => ({ seasonNumber, monitored: false })),
    });

  /** The series resource sent back in the one updateSeries call. */
  const put = () => callsTo("updateSeries")[0].args[0] as MockSeries;

  /** The seasons array on it. */
  const putSeasons = () => put().seasons;

  it("marks a season unmonitored once the sweep has unmonitored its whole run", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, monitored: true, onStreaming: true });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, monitored: true, onStreaming: true });
    sonarrHasSeasons(7, 1);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: false }]);
    // The season is settled after the episodes, never instead of them.
    expect(callsTo("setEpisodeMonitored")[0].args).toEqual([[101, 102], false]);
  });

  it("leaves the season alone while one aired episode is still monitored", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, monitored: false, onStreaming: true });
    // Not on streaming and monitored, so the sweep leaves it monitored.
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, monitored: true, onStreaming: false });
    sonarrHasSeasons(7, 1);

    await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("puts back the unaired episodes Sonarr's cascade clears", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, monitored: true, onStreaming: true, airDateUtc: PAST });
    // Still to air, monitored so Sonarr grabs it — the season write would
    // otherwise unmonitor it along with the rest of the season.
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, monitored: true, onStreaming: false, airDateUtc: FUTURE });
    sonarrHasSeasons(7, 1);

    await sweepAndWait();
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: false }]);

    // Order matters: the restore has to land *after* the season write, or the
    // cascade would simply clear it again.
    const sonarrCalls = arrCalls.filter((c) => c.client === "sonarr");
    const restoreAt = sonarrCalls.map((c) => c.method).lastIndexOf("setEpisodeMonitored");
    expect(restoreAt).toBeGreaterThan(sonarrCalls.map((c) => c.method).indexOf("updateSeries"));
    expect(sonarrCalls[restoreAt].args).toEqual([[102], true]);
    // And the snapshot still has it monitored, because it ends up monitored.
    const future = await prisma.episode.findFirstOrThrow({ where: { arrEpisodeId: 102 } });
    expect(future.monitored).toBe(true);
  });

  it("is not denied by an episode the provider never answered for", async () => {
    // Watchmode collapses a two-part finale into one record, so Sonarr's E24
    // matches nothing. Stored as a confident "not on streaming" it used to
    // deny the whole season; stored as unknown it is ignored, and the episode
    // itself is put back after the season write like any unaired one.
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Friends" });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 23, monitored: true, onStreaming: true });
    await makeEpisode(show.id, {
      arrEpisodeId: 102,
      episodeNumber: 24,
      monitored: true,
      onStreaming: false,
      streamingUnknown: true,
    });
    sonarrHasSeasons(7, 1);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: false }]);

    const sonarrCalls = arrCalls.filter((c) => c.client === "sonarr");
    const methods = sonarrCalls.map((c) => c.method);
    expect(methods.lastIndexOf("setEpisodeMonitored")).toBeGreaterThan(methods.indexOf("updateSeries"));
    expect(sonarrCalls[methods.lastIndexOf("setEpisodeMonitored")].args).toEqual([[102], true]);
    // The unanswered episode keeps its own monitoring throughout.
    expect((await prisma.episode.findFirstOrThrow({ where: { arrEpisodeId: 102 } })).monitored).toBe(true);
  });

  it("still refuses a season the provider answered nothing about", async () => {
    // Every episode unknown is not a spent season, it is no evidence at all.
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    await makeEpisode(show.id, { arrEpisodeId: 101, episodeNumber: 1, monitored: false, streamingUnknown: true });
    await makeEpisode(show.id, { arrEpisodeId: 102, episodeNumber: 2, monitored: false, streamingUnknown: true });
    sonarrHasSeasons(7, 1);

    await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("writes nothing when Sonarr already has the season unmonitored", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: true });
    sonarrSeries.set(7, {
      ...defaultSeries(7),
      seasons: [{ seasonNumber: 1, monitored: false }],
    });

    await sweepAndWait();
    expect(callsTo("getSeriesById")).toHaveLength(1);
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("changes only the qualifying seasons of a series", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    await makeEpisode(show.id, { arrEpisodeId: 101, seasonNumber: 1, monitored: true, onStreaming: true });
    await makeEpisode(show.id, { arrEpisodeId: 201, seasonNumber: 2, monitored: true, onStreaming: false });
    sonarrHasSeasons(7, 1, 2);

    await sweepAndWait();
    expect(putSeasons()).toEqual([
      { seasonNumber: 1, monitored: false },
      { seasonNumber: 2, monitored: true },
    ]);
  });

  it("previews the season change in a dry-run without writing it", async () => {
    await makeSettings({ applyChanges: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: true, onStreaming: true });
    sonarrHasSeasons(7, 1);

    const run = await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
    expect(callsTo("setEpisodeMonitored")).toHaveLength(0);
    const lines = (run.log as { level: string; msg: string }[]).map((l) => l.msg);
    expect(lines.some((m) => m.includes('Would mark season S1 of "Show" unmonitored'))).toBe(true);
  });

  it("marks a season monitored again once the sweep re-monitors an episode in it", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    // Left streaming, so the sweep re-monitors it.
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: false });
    sonarrHasOffSeasons(7, 1);

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(run.remonitoredEps).toBe(1);
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: true }]);
  });

  it("keeps the still-streaming episodes unmonitored when it turns a season on", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    // One episode left streaming and comes back; the other is still on it.
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: false });
    await makeEpisode(show.id, { arrEpisodeId: 102, monitored: false, onStreaming: true });
    sonarrHasOffSeasons(7, 1);

    await sweepAndWait();
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: true }]);

    // Sonarr's cascade monitors the whole season, so 102 has to be put back —
    // after the season write, or it would simply be flattened again.
    const sonarrCalls = arrCalls.filter((c) => c.client === "sonarr");
    const methods = sonarrCalls.map((c) => c.method);
    expect(methods.lastIndexOf("setEpisodeMonitored")).toBeGreaterThan(methods.indexOf("updateSeries"));
    expect(sonarrCalls[methods.lastIndexOf("setEpisodeMonitored")].args).toEqual([[102], false]);

    // The snapshot already had it unmonitored and still does.
    const streaming = await prisma.episode.findFirstOrThrow({ where: { arrEpisodeId: 102 } });
    expect(streaming.monitored).toBe(false);
  });

  it("turns a stale season on even when this sweep changed no episode", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    // Monitored and not on streaming, so the sweep leaves the episode alone.
    // The season flag still disagrees with it, and that is what gets fixed.
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: true, onStreaming: false });
    sonarrHasOffSeasons(7, 1);

    await sweepAndWait();
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: true }]);
    expect(callsTo("setEpisodeMonitored")).toHaveLength(0);
  });

  it("writes nothing when Sonarr already has a monitored season monitored", async () => {
    // The steady state for most of a library: one read, no write, no churn.
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: true, onStreaming: false });
    sonarrHasSeasons(7, 1);

    await sweepAndWait();
    expect(callsTo("getSeriesById")).toHaveLength(1);
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("settles a series with one season going off and another coming on", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 101, seasonNumber: 1, monitored: true, onStreaming: true });
    await makeEpisode(show.id, { arrEpisodeId: 201, seasonNumber: 2, monitored: false, onStreaming: false });
    sonarrSeries.set(7, {
      ...defaultSeries(7),
      seasons: [
        { seasonNumber: 1, monitored: true },
        { seasonNumber: 2, monitored: false },
      ],
    });

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    expect(putSeasons()).toEqual([
      { seasonNumber: 1, monitored: false },
      { seasonNumber: 2, monitored: true },
    ]);
  });

  it("unmonitors an ended show once its last season goes", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: true, onStreaming: true });
    sonarrSeries.set(7, {
      id: 7,
      monitored: true,
      status: "ended",
      seasons: [{ seasonNumber: 1, monitored: true }],
    });

    const run = await sweepAndWait();
    expect(run.status).toBe("SUCCESS");
    // The season this sweep is turning off counts towards "every season is
    // unmonitored" — waiting for the next run would be a wasted pass.
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: false }]);
    expect(put().monitored).toBe(false);
    // One PUT carries both flags.
    expect(callsTo("updateSeries")).toHaveLength(1);
    // And the snapshot follows, because the dashboard reads it.
    expect((await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 7 } })).monitored).toBe(false);
  });

  it("unmonitors an ended show whose seasons were already off", async () => {
    // The upgrade case: a previous release turned the seasons off, and there is
    // no episode change left to hang the series decision on.
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: true });
    sonarrSeries.set(7, {
      id: 7,
      monitored: true,
      status: "ended",
      seasons: [{ seasonNumber: 1, monitored: false }],
    });

    await sweepAndWait();
    expect(put().monitored).toBe(false);
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: false }]);
  });

  it("leaves a continuing show monitored however spent its seasons are", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: true });
    sonarrSeries.set(7, {
      id: 7,
      monitored: true,
      status: "continuing",
      seasons: [{ seasonNumber: 1, monitored: false }],
    });

    await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
    expect((await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 7 } })).monitored).toBe(true);
  });

  it("keeps an ended show whose specials are still monitored", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: true });
    sonarrSeries.set(7, {
      id: 7,
      monitored: true,
      status: "ended",
      // Sync never records season 0's episodes, but Sonarr still reports its
      // flag — and someone monitoring specials wants specials.
      seasons: [
        { seasonNumber: 0, monitored: true },
        { seasonNumber: 1, monitored: false },
      ],
    });

    await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("puts an ended show back on when a season comes back", async () => {
    // The trap the on-direction closes: without it the re-monitored season
    // would never be grabbed, because Sonarr checks the series flag first.
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: false });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: false });
    sonarrSeries.set(7, {
      id: 7,
      monitored: false,
      status: "ended",
      seasons: [{ seasonNumber: 1, monitored: false }],
    });

    const run = await sweepAndWait();
    expect(run.remonitoredEps).toBe(1);
    expect(putSeasons()).toEqual([{ seasonNumber: 1, monitored: true }]);
    expect(put().monitored).toBe(true);
    expect((await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 7 } })).monitored).toBe(true);
  });

  it("previews the series change in a dry-run without writing it", async () => {
    await makeSettings({ applyChanges: false, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: true, onStreaming: true });
    sonarrSeries.set(7, {
      id: 7,
      monitored: true,
      status: "ended",
      seasons: [{ seasonNumber: 1, monitored: true }],
    });

    const run = await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
    const lines = (run.log as { level: string; msg: string }[]).map((l) => l.msg);
    expect(lines.some((m) => m.includes('Would mark series "Show" unmonitored'))).toBe(true);
    expect((await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 7 } })).monitored).toBe(true);
  });

  it("says nothing about a series Sonarr lists no seasons for", async () => {
    // Not a spent library — a series Sonarr has not finished building.
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Show", monitored: true });
    await makeEpisode(show.id, { arrEpisodeId: 101, monitored: false, onStreaming: true });
    sonarrSeries.set(7, { id: 7, monitored: true, status: "ended", seasons: [] });

    await sweepAndWait();
    expect(callsTo("updateSeries")).toHaveLength(0);
  });

  it("keeps sweeping the rest of the library when a season write fails", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const a = await makeMediaItem(conn.id, { type: "TV", arrId: 7, title: "Broken" });
    await makeEpisode(a.id, { arrEpisodeId: 101, monitored: true, onStreaming: true });
    const b = await makeMediaItem(conn.id, { type: "TV", arrId: 8, title: "Fine" });
    await makeEpisode(b.id, { arrEpisodeId: 201, monitored: true, onStreaming: true });
    sonarrHasSeasons(7, 1);
    sonarrHasSeasons(8, 1);
    failing.add("sonarr.updateSeries");

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    // Both series were still attempted, and the episode work stands.
    expect(callsTo("updateSeries")).toHaveLength(2);
    expect(run.unmonitoredEps).toBe(2);
    expect(run.error).toContain('update seasons of "Broken"');
  });
});

describe("error isolation", () => {
  it("keeps sweeping other connections when one instance fails", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const radarr = await makeConnection({ type: "RADARR", baseUrl: "http://r:7878" });
    const sonarr = await makeConnection({ type: "SONARR", baseUrl: "http://s:8989" });
    await makeMediaItem(radarr.id, { arrId: 1, monitored: true, onStreaming: true });
    const show = await makeMediaItem(sonarr.id, { type: "TV", arrId: 2 });
    await makeEpisode(show.id, { arrEpisodeId: 401, monitored: true, onStreaming: true });

    failing.add("radarr.setMoviesMonitored");

    const run = await sweepAndWait();

    // Radarr's failure is reported…
    expect(run.status).toBe("FAILED");
    expect(run.error).toMatch(/setMoviesMonitored failed/);
    // …but Sonarr was still swept, and its snapshot updated.
    expect(callsTo("setEpisodeMonitored")).toHaveLength(1);
    expect((await prisma.episode.findFirstOrThrow()).monitored).toBe(false);
  });

  it("still searches at the end after a sweep failure", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: true });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, {
      arrId: 1,
      monitored: true,
      onStreaming: true,
      hasFile: false,
      movieFileId: null,
    });
    failing.add("radarr.setMoviesMonitored");

    await sweepAndWait();
    // The movie stayed monitored (the edit failed), so it is still searchable.
    expect(callsTo("searchMovies")).toHaveLength(1);
  });

  it("records a summary naming the failures, and does not claim success", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true, movieFileId: 11 });
    // Two instances, because a failed unmonitor rules out the delete behind it.
    const tv = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(tv.id, { type: "TV", arrId: 1 });
    await makeEpisode(show.id, { onStreaming: true });
    failing.add("radarr.setMoviesMonitored");
    failing.add("sonarr.deleteEpisodeFiles");

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    expect(run.error).toMatch(/2 error\(s\)/);
    const lines = (run.log as { level: string; msg: string }[]).map((l) => l.msg);
    expect(lines.some((m) => m.includes("setMoviesMonitored failed"))).toBe(true);
    expect(lines.some((m) => m.includes("deleteEpisodeFiles failed"))).toBe(true);
  });
});

describe("targeted sweep", () => {
  it("acts on the named movie and leaves the rest of the library alone", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, {
      arrId: 1,
      title: "Just Added",
      monitored: true,
      onStreaming: true,
      movieFileId: 11,
    });
    // Equally sweepable, but nobody asked about it.
    await makeMediaItem(conn.id, {
      arrId: 2,
      title: "Untouched",
      monitored: true,
      onStreaming: true,
      movieFileId: 12,
    });

    const run = await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Just Added" },
    ]);

    expect(run.status).toBe("SUCCESS");
    expect(run.unmonitoredMovies).toBe(1);
    expect(callsTo("setMoviesMonitored")[0].args).toEqual([[1], false]);
    expect(callsTo("deleteMovieFiles")[0].args).toEqual([[11]]);

    const untouched = await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 2 } });
    expect(untouched.monitored).toBe(true);
    expect(untouched.hasFile).toBe(true);
  });

  it("tells sync which titles to refresh, and to ignore its freshness windows", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });

    await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Just Added" },
    ]);

    // toMatchObject, not toEqual: the sweep also hands sync its abort check,
    // which is not what this test is about.
    expect(syncOptions[0]).toMatchObject({
      targets: [{ connectionId: conn.id, type: "MOVIE", arrId: 1 }],
      force: true,
    });
  });

  it("gives sync a way to be stopped, on a full sweep as well as a targeted one", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });

    await sweepAndWait();
    await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Just Added" },
    ]);

    // The sync phase is the long half of a sweep, so "Abort" that only took
    // effect once it was over would be no use on the run most worth stopping.
    for (const options of syncOptions) {
      expect((options as { checkAbort?: unknown }).checkAbort).toBeTypeOf("function");
    }
  });

  it("searches only the titles it covered", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: true });
    const conn = await makeConnection();
    const searchable = { monitored: true, onStreaming: false, hasFile: false, movieFileId: null };
    await makeMediaItem(conn.id, { arrId: 1, title: "Wanted", ...searchable });
    await makeMediaItem(conn.id, { arrId: 2, title: "Other", ...searchable });

    const run = await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Wanted" },
    ]);

    expect(run.searchedItems).toBe(1);
    expect(callsTo("searchMovies")[0].args).toEqual([[1]]);
  });

  it("skips connections none of the targets live on", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: true });
    const radarr = await makeConnection({ type: "RADARR", baseUrl: "http://r:7878" });
    const sonarr = await makeConnection({ type: "SONARR", baseUrl: "http://s:8989" });
    const show = await makeMediaItem(sonarr.id, { type: "TV", arrId: 9 });
    await makeEpisode(show.id, { arrEpisodeId: 901, monitored: true, onStreaming: true });
    await makeMediaItem(radarr.id, { arrId: 1, monitored: true, onStreaming: true });

    const run = await targetedSweepAndWait([
      { connectionId: sonarr.id, type: "TV", arrId: 9, title: "New Show" },
    ]);

    expect(run.unmonitoredEps).toBe(1);
    expect(run.unmonitoredMovies).toBe(0);
    // Nothing at all was asked of Radarr — not even the end-of-run search.
    expect(arrCalls.every((c) => c.client === "sonarr")).toBe(true);
  });

  it("sweeps several newly added titles in one run", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: false, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });
    await makeMediaItem(conn.id, { arrId: 2, monitored: true, onStreaming: true });
    await makeMediaItem(conn.id, { arrId: 3, monitored: true, onStreaming: true });

    const run = await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 1, title: "One" },
      { connectionId: conn.id, type: "MOVIE", arrId: 3, title: "Three" },
    ]);

    expect(run.unmonitoredMovies).toBe(2);
    expect(callsTo("setMoviesMonitored")[0].args).toEqual([[1, 3], false]);
    expect((await prisma.mediaItem.findFirstOrThrow({ where: { arrId: 2 } })).monitored).toBe(true);
  });

  it("says so when Sonarr has not built the episode list yet", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    await makeMediaItem(conn.id, { type: "TV", arrId: 9, title: "Brand New" });

    const run = await targetedSweepAndWait([
      { connectionId: conn.id, type: "TV", arrId: 9, title: "Brand New" },
    ]);

    expect(run.status).toBe("SUCCESS");
    const lines = (run.log as { level: string; msg: string }[]).map((l) => l.msg);
    expect(lines.some((m) => m.includes("has no episodes in Sonarr yet"))).toBe(true);
  });

  it("opens the run log by naming what it is sweeping and why", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });

    const run = await targetedSweepAndWait([
      { connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Just Added" },
    ]);

    const first = (run.log as { msg: string }[])[0].msg;
    expect(first).toContain("webhook-triggered");
    expect(first).toContain('"Just Added"');
  });

  it("reports the outcome to the caller once the detached body is done", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, monitored: true, onStreaming: true });

    const outcomes: { ok: boolean }[] = [];
    const id = await runTargetedSweep(
      [{ connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Just Added" }],
      { onFinished: async (o) => void outcomes.push(o) }
    );
    await awaitRun(id);
    await waitFor(async () => outcomes.length > 0);
    expect(outcomes[0].ok).toBe(true);

    // A sweep that hit item failures is reported as a failure, so the queue can
    // decide whether the titles are worth another attempt.
    failing.add("radarr.setMoviesMonitored");
    await prisma.mediaItem.updateMany({ data: { monitored: true } });
    const second = await runTargetedSweep(
      [{ connectionId: conn.id, type: "MOVIE", arrId: 1, title: "Just Added" }],
      { onFinished: async (o) => void outcomes.push(o) }
    );
    await awaitRun(second);
    await waitFor(async () => outcomes.length > 1);
    expect(outcomes[1].ok).toBe(false);
  });

  it("refuses a targeted sweep with nothing to target", async () => {
    await makeSettings();
    await expect(runTargetedSweep([])).rejects.toThrow(/at least one title/);
  });
});

describe("aborting a sweep in flight", () => {
  it("stops at the next title instead of filing the abort as an item failure", async () => {
    await makeSettings({ applyChanges: true, removeMissingTmdbMovies: true, searchAtEnd: true });
    const conn = await makeConnection();
    // The first title takes the one-at-a-time removal path, which runs inside
    // ErrorCollector.attempt — so the abort is noticed where every other error
    // is recorded and swallowed. If it were swallowed too, the sweep would carry
    // straight on to the second title.
    await makeMediaItem(conn.id, { arrId: 7, title: "Gone from TMDB", tmdbMissing: true });
    await makeMediaItem(conn.id, { arrId: 8, title: "On Netflix", monitored: true, onStreaming: true });

    let release!: () => void;
    held.set("radarr.deleteMovie", new Promise<void>((r) => (release = r)));

    const id = await runSweep();
    await waitFor(async () => callsTo("deleteMovie").length === 1);
    expect(await requestRunAbort(id)).toEqual({ status: "requested" });
    // Checkpoints poll no more often than this, so the next one to actually look
    // is the first one this far past the last.
    await new Promise((r) => setTimeout(r, ABORT_POLL_MS + 200));
    release();

    const run = await awaitRun(id);
    expect(run.status).toBe("ABORTED");
    expect(run.error).toMatch(/stopped from the runs page/i);
    // The abort travelled past the collector rather than being logged as one
    // more broken title and counted into a partial-failure summary.
    expect(run.error).not.toMatch(/error\(s\)/i);

    // The first title's removal stands; the second was never touched, and the
    // end-of-run search — several checkpoints later — never started.
    expect(run.removedMovies).toBe(1);
    expect(callsTo("setMoviesMonitored")).toHaveLength(0);
    expect(callsTo("searchMovies")).toHaveLength(0);
    expect(await prisma.mediaItem.findFirst({ where: { arrId: 8 } })).toMatchObject({
      monitored: true,
    });
  });

  it("drops the queued titles of an aborted webhook sweep instead of re-queueing them", async () => {
    // Releasing the claim would put them straight back, and the queue worker
    // would start the very sweep the admin just stopped.
    await makeSettings({ applyChanges: true, removeMissingTmdbMovies: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 7, title: "Gone from TMDB", tmdbMissing: true });
    await makeMediaItem(conn.id, { arrId: 8, title: "On Netflix", monitored: true, onStreaming: true });

    const outcomes: { ok: boolean; error?: Error }[] = [];
    let release!: () => void;
    held.set("radarr.deleteMovie", new Promise<void>((r) => (release = r)));

    const id = await runTargetedSweep(
      [
        { connectionId: conn.id, type: "MOVIE", arrId: 7, title: "Gone from TMDB" },
        { connectionId: conn.id, type: "MOVIE", arrId: 8, title: "On Netflix" },
      ],
      { onFinished: async (o) => void outcomes.push(o) }
    );
    await waitFor(async () => callsTo("deleteMovie").length === 1);
    await requestRunAbort(id);
    await new Promise((r) => setTimeout(r, ABORT_POLL_MS + 200));
    release();

    expect((await awaitRun(id)).status).toBe("ABORTED");
    await waitFor(async () => outcomes.length > 0);
    // The queue is told it failed — and told *why*, which is what lets it tell
    // "stopped on purpose" apart from "this sweep is worth another go".
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].error?.name).toBe("RunAbortedError");
  });
});

describe("never deleting what is still wanted", () => {
  const doubleEpisode = async (second: { monitored?: boolean; onStreaming?: boolean }) => {
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1, title: "Show" });
    await makeEpisode(show.id, { arrEpisodeId: 1, episodeNumber: 1, onStreaming: true, episodeFileId: 77 });
    await makeEpisode(show.id, {
      arrEpisodeId: 2,
      episodeNumber: 2,
      episodeFileId: 77,
      streamingUnknown: true,
      ...second,
    });
  };

  it.each([true, false])(
    "keeps a double episode's file while one half is wanted (applyChanges: %s)",
    async (applyChanges) => {
      await makeSettings({ applyChanges, deleteFiles: true, searchAtEnd: true });
      await doubleEpisode({});
      const run = await sweepAndWait();
      expect(run.status).toBe("SUCCESS");
      expect(run.unmonitoredEps).toBe(1);
      expect(run.deletedFiles).toBe(0);
      expect(callsTo("deleteEpisodeFiles")).toEqual([]);
      // The second half of the old bug: having lost its file, it was re-fetched.
      expect(callsTo("searchEpisodes")).toEqual([]);
    }
  );

  it("deletes it once neither half is", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    await doubleEpisode({ monitored: false });
    expect((await sweepAndWait()).deletedFiles).toBe(1);
  });

  it("keeps a movie's file and download when Radarr refuses to unmonitor it", async () => {
    await makeSettings({
      applyChanges: true,
      deleteFiles: true,
      cancelQueuedDownloads: true,
      searchAtEnd: false,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, onStreaming: true, movieFileId: 5 });
    // No cached file id: the path that looks the file up one movie at a time.
    await makeMediaItem(conn.id, { arrId: 2, onStreaming: true, movieFileId: null });
    arrQueue.set("radarr", [
      { id: 9, movieId: 1, downloadId: "d", trackedDownloadState: "downloading" },
    ]);
    failing.add("radarr.setMoviesMonitored");

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    expect(run.deletedFiles).toBe(0);
    for (const m of ["deleteMovieFiles", "deleteMovieFile", "removeFromQueue"]) {
      expect(callsTo(m)).toEqual([]);
    }
    expect(await prisma.mediaItem.count({ where: { hasFile: true, monitored: true } })).toBe(2);
  });

  it("keeps episode files when Sonarr refuses to unmonitor", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1 });
    await makeEpisode(show.id, { arrEpisodeId: 1, onStreaming: true, episodeFileId: 7 });
    failing.add("sonarr.setEpisodeMonitored");

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    expect(callsTo("deleteEpisodeFiles")).toEqual([]);
    expect(callsTo("updateSeries")).toEqual([]);
  });
});

describe("a library that could not be synced", () => {
  it("is not swept or searched, and fails the run, while the others carry on", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: true });
    const down = await makeConnection({ name: "Down" });
    const up = await makeConnection({ name: "Up", baseUrl: "http://up.test:7878" });
    await makeMediaItem(down.id, { arrId: 1, onStreaming: true, movieFileId: 5 });
    await makeMediaItem(down.id, { arrId: 3, hasFile: false });
    await makeMediaItem(up.id, { arrId: 2, onStreaming: true, movieFileId: 6 });
    failedConnections = [{ id: down.id, name: "Down", error: "timed out" }];

    const run = await sweepAndWait();
    expect(run.status).toBe("FAILED");
    expect(run.error).toContain("timed out");
    expect(callsTo("setMoviesMonitored").map((c) => c.args)).toEqual([[[2], false]]);
    expect(callsTo("deleteMovieFiles").map((c) => c.args)).toEqual([[[6]]]);
    expect(callsTo("searchMovies")).toEqual([]);
  });

  it("leaves out a targeted title that could not be fetched", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, onStreaming: true });
    await makeMediaItem(conn.id, { arrId: 2, onStreaming: true });
    unrefreshedTitles = [{ connectionId: conn.id, arrId: 1 }];
    const target = (arrId: number): SweepTarget => ({
      connectionId: conn.id,
      type: "MOVIE",
      arrId,
      title: `Movie ${arrId}`,
    });

    const run = await targetedSweepAndWait([target(1), target(2)]);
    expect(run.status).toBe("FAILED");
    expect(callsTo("setMoviesMonitored").map((c) => c.args)).toEqual([[[2], false]]);
  });
});

describe("the change limit", () => {
  /** Two deletions and one re-monitor: three changes. */
  const setup = async (over: Record<string, unknown> = {}) => {
    await makeSettings({
      applyChanges: true,
      deleteFiles: true,
      searchAtEnd: false,
      sweepChangeLimit: 2,
      ...over,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, title: "Gone", onStreaming: true, movieFileId: 5 });
    await makeMediaItem(conn.id, { arrId: 2, onStreaming: true, movieFileId: 6 });
    await makeMediaItem(conn.id, { arrId: 3, monitored: false, hasFile: false });
  };

  it("changes nothing when it would be exceeded, and says what it would have done", async () => {
    await setup();
    const run = await sweepAndWait();
    expect(run).toMatchObject({ status: "FAILED", held: true, deletedFiles: 0, unmonitoredMovies: 0 });
    expect(run.error).toContain("3 changes");
    expect(JSON.stringify(run.log)).toContain("Would delete file for");
    expect(arrCalls).toEqual([]);
  });

  it("lets a sweep of exactly the limit through", async () => {
    await setup({ sweepChangeLimit: 3 });
    const run = await sweepAndWait();
    expect(run).toMatchObject({ status: "SUCCESS", held: false, deletedFiles: 2 });
  });

  it("applies once an admin approves it", async () => {
    await setup();
    const run = await awaitRun(await runSweep("manual", { ignoreChangeLimit: true }));
    expect(run).toMatchObject({ status: "SUCCESS", deletedFiles: 2, remonitoredMovies: 1 });
  });

  it("does not hold a dry-run, which changes nothing anyway", async () => {
    await setup({ applyChanges: false });
    expect((await sweepAndWait()).status).toBe("SUCCESS");
  });
});

describe("the grace period", () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000);

  it("leaves a recently changed title alone, purge included, until it is over", async () => {
    await makeSettings({
      applyChanges: true,
      deleteFiles: true,
      purgeUnmonitoredFiles: true,
      searchAtEnd: false,
      streamingGraceDays: 2,
    });
    const conn = await makeConnection();
    await makeMediaItem(conn.id, { arrId: 1, onStreaming: true, answerChangedAt: hoursAgo(47) });
    // Just left streaming: a purge must not take the file it is about to want.
    await makeMediaItem(conn.id, { arrId: 2, monitored: false, answerChangedAt: hoursAgo(1) });
    await makeMediaItem(conn.id, { arrId: 3, onStreaming: true, answerChangedAt: hoursAgo(49) });
    // Never changed, so there is nothing to wait out.
    await makeMediaItem(conn.id, { arrId: 4, onStreaming: true });

    const run = await sweepAndWait();
    expect(run).toMatchObject({ unmonitoredMovies: 2, remonitoredMovies: 0, deletedFiles: 2 });
    expect(callsTo("setMoviesMonitored").map((c) => c.args)).toEqual([[[3, 4], false]]);
  });

  it("does not delay an assumed episode", async () => {
    await makeSettings({ applyChanges: true, searchAtEnd: false, streamingGraceDays: 7 });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1 });
    const base = { onStreaming: true, answerChangedAt: hoursAgo(1) };
    await makeEpisode(show.id, { ...base, arrEpisodeId: 1, streamingInferred: true });
    await makeEpisode(show.id, { ...base, arrEpisodeId: 2, episodeNumber: 2 });
    expect((await sweepAndWait()).unmonitoredEps).toBe(1);
  });
});

describe("space reclaimed", () => {
  it.each([true, false])("adds up what is deleted (applyChanges: %s)", async (applyChanges) => {
    await makeSettings({ applyChanges, deleteFiles: true, searchAtEnd: false });
    const radarr = await makeConnection();
    await makeMediaItem(radarr.id, { arrId: 1, onStreaming: true, sizeOnDisk: 1000 });
    const sonarr = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(sonarr.id, { type: "TV", arrId: 1 });
    // One file across two episodes frees its size once.
    for (const n of [1, 2]) {
      await makeEpisode(show.id, { arrEpisodeId: n, episodeNumber: n, onStreaming: true, episodeFileId: 7 });
    }
    episodeFiles = [{ id: 7, size: 200 }, { id: 8, size: 999 }];
    expect((await sweepAndWait()).reclaimedBytes).toBe(1200);
  });

  it("costs the run nothing when Sonarr will not say", async () => {
    await makeSettings({ applyChanges: true, deleteFiles: true, searchAtEnd: false });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 1 });
    await makeEpisode(show.id, { onStreaming: true });
    failing.add("sonarr.getEpisodeFiles");
    expect(await sweepAndWait()).toMatchObject({ status: "SUCCESS", deletedFiles: 1, reclaimedBytes: 0 });
  });
});

describe("the search limit", () => {
  const PAST = new Date("2020-01-01T00:00:00Z");
  const missing = { onStreaming: false, hasFile: false, episodeFileId: null, airDateUtc: PAST };
  const searched = () => callsTo("searchMovies").flatMap((c) => c.args[0] as number[]);

  async function movies(n: number) {
    const conn = await makeConnection();
    for (let i = 1; i <= n; i++) await makeMediaItem(conn.id, { arrId: i, hasFile: false });
    return conn;
  }

  it("works through a backlog over successive sweeps, then starts again", async () => {
    await makeSettings({ applyChanges: true, searchLimit: 2 });
    await movies(3);
    const first = await sweepAndWait();
    expect(first.searchedItems).toBe(2);
    expect(JSON.stringify(first.log)).toContain("1 more search(es) left");
    expect(searched()).toEqual([1, 2]);
    await sweepAndWait();
    expect(searched()).toEqual([1, 2, 3, 1]);
  });

  it("lets a title that just left streaming jump the queue", async () => {
    await makeSettings({ applyChanges: true, searchLimit: 1 });
    const conn = await movies(3);
    await makeMediaItem(conn.id, { arrId: 9, monitored: false, hasFile: false });
    await sweepAndWait();
    expect(searched()).toEqual([9]);
    // Once searched it takes its turn like the rest.
    await sweepAndWait();
    expect(searched()).toEqual([9, 1]);
  });

  it("does the same for an episode, and counts a season as one search", async () => {
    await makeSettings({ applyChanges: true, searchLimit: 2 });
    const conn = await makeConnection({ type: "SONARR" });
    const show = await makeMediaItem(conn.id, { type: "TV", arrId: 7 });
    for (const n of [1, 2, 3]) {
      await makeEpisode(show.id, { arrEpisodeId: n, episodeNumber: n, ...missing });
    }
    for (const n of [4, 5, 6]) {
      await makeEpisode(show.id, { arrEpisodeId: n, seasonNumber: n, episodeNumber: 1, ...missing });
    }
    await prisma.episode.update({
      where: { mediaId_arrEpisodeId: { mediaId: show.id, arrEpisodeId: 6 } },
      data: { monitored: false },
    });
    const run = await sweepAndWait();
    expect(callsTo("searchSeason").map((c) => c.args)).toEqual([[7, 1]]);
    expect(callsTo("searchEpisodes").map((c) => c.args)).toEqual([[[6]]]);
    expect(run.searchedItems).toBe(4);
    expect(await prisma.episode.count({ where: { lastSearchedAt: { not: null } } })).toBe(4);
    expect(await prisma.episode.count({ where: { searchFirst: true } })).toBe(0);
  });

  it("uses up nobody's turn in a dry-run or when the search is refused", async () => {
    await makeSettings({ applyChanges: false, searchLimit: 2 });
    await movies(3);
    expect((await sweepAndWait()).searchedItems).toBe(2);
    await makeSettings({ applyChanges: true });
    failing.add("radarr.searchMovies");
    expect((await sweepAndWait()).status).toBe("FAILED");
    expect(await prisma.mediaItem.count({ where: { lastSearchedAt: { not: null } } })).toBe(0);
  });
});
