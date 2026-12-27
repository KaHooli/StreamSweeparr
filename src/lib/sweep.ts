/**
 * Sweep engine — the core StreamSweeparr workflow.
 *
 * For every enabled connection:
 *   1. UNMONITOR + DELETE: monitored items (movies / episodes) that are now
 *      available on a selected streaming service are set to unmonitored and,
 *      if enabled, their files are deleted. If `cancelQueuedDownloads` is on,
 *      one that is *mid-download* also has its download cancelled and dropped
 *      from the download client — otherwise Sonarr/Radarr finish fetching a
 *      title we have just decided nobody needs, because an unmonitored flag
 *      stops new grabs but does not abandon one already in flight.
 *   2. RE-MONITOR: unmonitored items that are NO LONGER on any selected
 *      streaming service are set back to monitored.
 *   3. PURGE (optional, `purgeUnmonitoredFiles`): delete files for every item
 *      that is still unmonitored once 1 and 2 are decided. Unlike `deleteFiles`
 *      — which only covers titles this sweep just unmonitored — this also clears
 *      an unmonitored back-catalogue. Items re-monitored by 2 are never purged.
 *      With `cancelQueuedDownloads` also on, the same back-catalogue has its
 *      in-progress downloads cancelled: purging a library while the download
 *      client is still filling it back up only empties it on paper.
 *   4. SEASONS + SERIES (Sonarr only): Sonarr's own flags are brought into line
 *      with what sits underneath them. A season goes off once every *aired*
 *      episode of it is unmonitored and on while it still holds a monitored
 *      one; the series itself goes off once it has **ended** and every season
 *      is unmonitored, and on while any season is. Those flags are what a newly
 *      aired episode inherits and what Sonarr checks before grabbing anything,
 *      so leaving them wrong decides whether a show the user already streams
 *      keeps collecting episodes.
 *   5. SEARCH: at the end, trigger a search for everything left monitored that
 *      is still missing a file, grouping episodes into season searches wherever
 *      that cannot pull back an episode the sweep just unmonitored. Searching
 *      per episode is what an indexer feels, so this is where the run's cost to
 *      the outside world is decided — see `planEpisodeSearch`, and
 *      `takeSearches` for how `searchLimit` spreads it over several sweeps.
 *
 * A run always syncs first so decisions are based on fresh data. When
 * `applyChanges` is false the run is a dry-run: it records what *would* happen
 * without mutating Sonarr/Radarr. A connection the sync could not read is left
 * out, and a LIVE run over `sweepChangeLimit` stops before changing anything.
 */

import type { MediaType } from "@/generated/prisma/client";
import { prisma, getSettings } from "./db";
import {
  SonarrClient,
  RadarrClient,
  isCancellableQueueItem,
  type ArrQueueItem,
} from "./arr";
import { runSync, type SyncTarget } from "./sync";
import {
  startRun,
  RunAbortedError,
  RunContext,
  RunHeldError,
  emptyCounts,
  type CheckAbort,
  type LogLevel,
  type RunCounts,
} from "./jobs";
import { describeSchedule } from "./schedule";
import { isSettling, limitedChanges } from "./sweepLimits";

type Push = (level: LogLevel, msg: string) => void;

/**
 * Collects per-item failures so one unreachable title cannot abandon the rest
 * of the library.
 *
 * A sweep walks thousands of titles across several instances. Letting an
 * exception propagate would mean a single 500 on movie #12 leaves #13 onward
 * untouched. Instead every item is attempted, failures are logged where they
 * happen, and the run ends FAILED with a summary — a partial sweep should never
 * be mistaken for a clean one.
 */
class ErrorCollector {
  readonly messages: string[] = [];

  constructor(private push: Push) {}

  /** Run `fn`, recording and swallowing any error. */
  async attempt<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (e) {
      // An abort is not an item failure — it is the run being told to stop, so
      // it has to travel straight through the collector. Recorded and swallowed
      // like anything else, it would be logged as a broken title and the sweep
      // would carry on to the next one, which is the opposite of what was asked.
      if (e instanceof RunAbortedError) throw e;
      this.record(what, e);
      return undefined;
    }
  }

  record(what: string, e: unknown) {
    const msg = `${what}: ${(e as Error).message}`;
    this.messages.push(msg);
    this.push("warn", msg);
  }

  get count() {
    return this.messages.length;
  }

  /** A summary suitable for the run's `error` field, or null if all was well. */
  summary(): string | null {
    if (!this.messages.length) return null;
    const shown = this.messages.slice(0, 5);
    const rest = this.messages.length - shown.length;
    return (
      `Sweep finished with ${this.messages.length} error(s). ` +
      shown.join(" | ") +
      (rest > 0 ? ` | …and ${rest} more (see the run log).` : "")
    );
  }
}

/** Thrown at the very end of a sweep that completed but hit item failures. */
export class SweepPartialFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SweepPartialFailure";
  }
}

/** What kicked the sweep off — recorded in the run log. */
export type SweepTrigger = "manual" | "schedule" | "webhook";

/**
 * One title a sweep should confine itself to.
 *
 * A targeted sweep is the whole sweep — same sync, same decision matrix, same
 * end-of-run search — with every database query narrowed to these titles. That
 * is what makes "Sonarr just added a show, check that show" cost one Watchmode
 * call instead of a library-wide pass.
 */
export interface SweepTarget {
  connectionId: number;
  type: MediaType;
  arrId: number;
  /** For the run log; the sweep re-reads everything it acts on. */
  title: string;
}

/**
 * Start a sweep in the background (behind the run lock). Returns the runId.
 * Throws RunLockError if another run is active.
 */
export async function runSweep(
  trigger: SweepTrigger = "manual",
  /** `ignoreChangeLimit`: an admin has approved a sweep the limit held. */
  opts: { ignoreChangeLimit?: boolean } = {}
): Promise<number> {
  const settings = await getSettings();
  const dryRun = !settings.applyChanges;
  return startRun("SWEEP", dryRun, (ctx) =>
    sweepBody(ctx, dryRun, trigger, undefined, opts.ignoreChangeLimit)
  );
}

/**
 * Start a sweep confined to `targets` — the webhook path.
 *
 * `onFinished` runs once the body is done, before the run is finalised, and is
 * how the caller learns the outcome of work that is otherwise detached: the
 * queue uses it to drop the titles it handed over, or to put them back.
 */
export async function runTargetedSweep(
  targets: SweepTarget[],
  opts: {
    trigger?: SweepTrigger;
    onFinished?: (outcome: { ok: boolean; error?: Error }) => Promise<void>;
  } = {}
): Promise<number> {
  if (!targets.length) throw new Error("A targeted sweep needs at least one title.");
  const settings = await getSettings();
  const dryRun = !settings.applyChanges;
  return startRun("SWEEP", dryRun, async (ctx) => {
    let outcome: { ok: boolean; error?: Error } = { ok: false };
    try {
      await sweepBody(ctx, dryRun, opts.trigger ?? "webhook", targets);
      outcome = { ok: true };
    } catch (e) {
      outcome = { ok: false, error: e as Error };
      throw e;
    } finally {
      if (opts.onFinished) {
        // A bookkeeping failure must not turn a completed sweep into a failed
        // one — the run log is the record of what actually happened.
        await opts.onFinished(outcome).catch(() => {});
      }
    }
  });
}

/** Human-readable list of the titles a targeted sweep covers. */
function describeTargets(targets: SweepTarget[]): string {
  const shown = targets.slice(0, 5).map((t) => `"${t.title}"`);
  const rest = targets.length - shown.length;
  return shown.join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

async function sweepBody(
  ctx: RunContext,
  dryRun: boolean,
  trigger: SweepTrigger,
  targets?: SweepTarget[],
  ignoreChangeLimit = false
): Promise<void> {
  const settings = await getSettings();
  const push: Push = (level, msg) => ctx.push(level, msg);
  // Handed to every phase so an admin's "Abort" lands between titles rather
  // than only between whole connections.
  const checkAbort: CheckAbort = () => ctx.checkAbort();
  const counts = ctx.counts;
  const mode = dryRun ? "DRY-RUN" : "LIVE";

  push(
    "info",
    targets
      ? `Starting webhook-triggered ${mode} sweep for ${targets.length} newly added ` +
          `title(s): ${describeTargets(targets)}.`
      : trigger === "schedule"
      ? `Starting scheduled ${mode} sweep (${describeSchedule(settings.sweepIntervalHours)}).`
      : `Starting ${mode} sweep.`
  );

  const errors = new ErrorCollector(push);

  // Which *arr ids each connection is limited to, or null for the whole library.
  const scope = targets ? targetsByConnection(targets) : null;

  // 1. Refresh snapshot first. A targeted sweep forces the provider lookup: it
  // is running *because* something just changed for these titles, so a cached
  // answer is the wrong one to act on.
  push("info", "Syncing latest state from Sonarr/Radarr + Watchmode…");
  const sync = await runSync(push, {
    ...(targets ? { targets: targets.map(toSyncTarget), force: true } : {}),
    checkAbort,
  });
  push(
    "info",
    `Synced ${sync.movies} movies (${sync.onStreamingMovies} on streaming), ${sync.series} series (${sync.onStreamingSeries} on streaming).`
  );
  for (const e of sync.errors) push("warn", e);

  // What sync could not refresh is not swept. Its rows are the last good sync's
  // picture, and acting on that deletes files for a library that may have moved
  // on since — then reports success, because every call it made went through.
  const stale = new Set(sync.failedConnections.map((f) => f.id));
  for (const f of sync.failedConnections) {
    errors.record(`[${f.name}] not swept, because it could not be synced`, new Error(f.error));
  }
  for (const t of sync.unrefreshedTitles) {
    const ids = scope?.get(t.connectionId);
    if (!ids) continue;
    scope!.set(t.connectionId, ids.filter((id) => id !== t.arrId));
    const title = targets?.find(
      (x) => x.connectionId === t.connectionId && x.arrId === t.arrId
    )?.title;
    errors.record(`"${title ?? t.arrId}" not swept`, new Error("it could not be synced"));
  }

  const connections = settings.connections.filter(
    (c) => c.enabled && !stale.has(c.id) && (!scope || !!scope.get(c.id)?.length)
  );

  /** One pass over every connection, for real or as a preview. */
  const sweepAll = async (pass: SweepPass) => {
    for (const conn of connections) {
      await checkAbort();
      const arrIds = scope?.get(conn.id);
      // A connection that falls over (unreachable instance, bad API key) must
      // not take the other connections down with it.
      await pass.errors.attempt(`[${conn.name}] sweep`, () =>
        conn.type === "RADARR"
          ? sweepRadarr(conn, settings, pass, checkAbort, arrIds)
          : sweepSonarr(conn, settings, pass, checkAbort, arrIds)
      );
    }
  };

  if (!dryRun && !ignoreChangeLimit && settings.sweepChangeLimit > 0) {
    await enforceChangeLimit(settings.sweepChangeLimit, sweepAll, push);
  }

  await sweepAll({ dryRun, preview: false, counts, push, errors });

  // 5. Search the monitored items this sweep covered.
  if (settings.searchAtEnd) {
    push(
      "info",
      targets
        ? "Triggering search for the monitored items among these titles…"
        : "Triggering search for all monitored items…"
    );
    // Everything wanted is listed before anything is sent, because the limit is
    // shared: how much of it Radarr may use depends on what Sonarr has waiting.
    const wanted: Search[][] = [];
    for (const conn of connections) {
      await checkAbort();
      const arrIds = scope?.get(conn.id);
      let list: Search[] = [];
      await errors.attempt(`[${conn.name}] search`, async () => {
        list = await (conn.type === "RADARR" ? radarrSearches : sonarrSearches)(conn.id, arrIds);
      });
      wanted.push(list);
    }
    const chosen = takeSearches(wanted, settings.searchLimit);
    for (const [i, conn] of connections.entries()) {
      await checkAbort();
      await errors.attempt(`[${conn.name}] search`, () =>
        runSearches(conn, chosen[i], dryRun, counts, push)
      );
    }
    const waiting = wanted.flat().length - chosen.flat().length;
    if (waiting) {
      push(
        "info",
        `Search limit of ${settings.searchLimit} reached; ${waiting} more search(es) ` +
          `left for later sweeps.`
      );
    }
  }

  // Note: no post-run resync. The sweep already updates the DB snapshot as it
  // toggles monitoring / deletes files, so the dashboard is current — and this
  // avoids a second full Watchmode pull (previously doubling TV credit usage).
  const summary = errors.summary();
  if (summary) {
    // Everything that could be done has been done — but the run did not fully
    // succeed, and saying SUCCESS here would hide that.
    push("warn", `Sweep finished with ${errors.count} error(s).`);
    throw new SweepPartialFailure(summary);
  }

  push("info", "Sweep complete.");
}

/** How one pass over the library behaves, and where it reports to. */
interface SweepPass {
  /** Decide and report, change nothing. */
  dryRun: boolean;
  /**
   * A dry pass made only to count changes. It leaves out the reads that cost a
   * request per series and tell the change limit nothing.
   */
  preview: boolean;
  counts: RunCounts;
  push: Push;
  errors: ErrorCollector;
}

/**
 * Stop a LIVE sweep that would change more than the user allowed.
 *
 * The whole sweep is planned before any of it is applied, as a dry pass over the
 * snapshot sync has just written. Counting while applying would stop at the
 * limit instead of before it, having already deleted that many files.
 *
 * What the pass reported is thrown away unless the sweep is held, when it goes
 * into the run log: that list is what the admin is being asked to approve. The
 * run's counters stay at zero, because nothing happened.
 */
async function enforceChangeLimit(
  limit: number,
  sweepAll: (pass: SweepPass) => Promise<void>,
  push: Push
): Promise<void> {
  const planned: Parameters<Push>[] = [];
  const record: Push = (...line) => void planned.push(line);
  const counts = emptyCounts();
  await sweepAll({
    dryRun: true,
    preview: true,
    counts,
    push: record,
    errors: new ErrorCollector(record),
  });

  const changes = limitedChanges(counts);
  if (changes <= limit) return;

  push("warn", "Stopped by the change limit. This is what the sweep would have done:");
  for (const line of planned) push(...line);
  throw new RunHeldError(
    `This sweep would make ${changes} changes, over your limit of ${limit}: ` +
      `${counts.deletedFiles} file(s) deleted, ${counts.removedMovies} movie(s) removed, ` +
      `${counts.cancelledDownloads} download(s) cancelled, ` +
      `${counts.remonitoredMovies + counts.remonitoredEps} title(s) re-monitored. ` +
      `Nothing was changed. Check the log, then apply it from the Runs page or raise the limit.`
  );
}

/** Drop the label a targeted sweep carries for the run log. */
function toSyncTarget(t: SweepTarget): SyncTarget {
  return { connectionId: t.connectionId, type: t.type, arrId: t.arrId };
}

/** Connection id -> the *arr ids a targeted sweep is confined to on it. */
function targetsByConnection(targets: SweepTarget[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const t of targets) {
    const ids = out.get(t.connectionId) ?? [];
    if (!ids.includes(t.arrId)) ids.push(t.arrId);
    out.set(t.connectionId, ids);
  }
  return out;
}

/**
 * A Prisma `where` fragment confining a query to a targeted sweep's ids.
 * Undefined means "the whole library", which is the unscoped sweep.
 */
function arrIdFilter(arrIds?: number[]) {
  return arrIds ? { arrId: { in: arrIds } } : {};
}

/** What the sweep should do with one item's monitoring flag. */
export type MonitorAction = "unmonitor" | "remonitor" | "none";

/** Why an item's file should be deleted, or null to keep it. */
export type DeleteReason = "on streaming" | "unmonitored";

/**
 * Why an item's in-progress download should be cancelled, or null to let it
 * finish. Deliberately the same two reasons as `DeleteReason` and kept as its
 * own type: the file and the download are separate decisions that happen to
 * answer to the same pair of settings.
 */
export type CancelReason = "on streaming" | "unmonitored";

/**
 * The distinct service names across some stored `streamingInfo` blobs, sorted
 * so the same match always reads the same way in the log.
 *
 * One service routinely appears several times — once per episode, and again per
 * region and per type (subscription, ads) — and the reader only wants to know
 * which one to open. The column is untyped JSON that older syncs wrote too, so
 * anything without a usable name is ignored rather than trusted.
 */
export function serviceNames(infos: Iterable<unknown>): string[] {
  const names = new Set<string>();
  for (const info of infos) {
    if (!Array.isArray(info)) continue;
    for (const entry of info as ({ name?: unknown } | null)[]) {
      if (typeof entry?.name === "string" && entry.name) names.add(entry.name);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * A run-log reason, naming the matched services when it is "on streaming":
 * `on streaming; HBO Max, Netflix`. "Unmonitored" is left bare — the services
 * are not why that action is being taken. So is a match with no names stored,
 * since the decision rests on `onStreaming` and not on this blob.
 */
export function describeReason(
  reason: DeleteReason | CancelReason,
  infos: Iterable<unknown>
): string {
  if (reason !== "on streaming") return reason;
  const names = serviceNames(infos);
  return names.length ? `${reason}; ${names.join(", ")}` : reason;
}

export interface ItemPlan {
  monitor: MonitorAction;
  deleteFile: DeleteReason | null;
  /** Cancel this item's in-progress download and drop it from the client. */
  cancelDownload: CancelReason | null;
}

/**
 * Decide what happens to a single movie/episode. Pure: no I/O, so the whole
 * decision matrix (including the destructive ones) is unit-testable.
 *
 * Monitoring:
 *   - monitored + on streaming            -> unmonitor
 *   - unmonitored + confidently not on it -> remonitor
 *   - unknown streaming status            -> leave alone, so a Watchmode/TMDB
 *     outage can never re-monitor an entire library
 *
 * File deletion (at most one reason, so a file is never queued twice):
 *   - `deleteFiles` covers only the item this sweep just unmonitored.
 *   - `purgeUnmonitoredFiles` additionally covers anything left unmonitored,
 *     which is what clears a pre-existing unmonitored back-catalogue. Items
 *     being re-monitored are excluded: they are monitored once the sweep ends,
 *     so their files must survive.
 *
 * Download cancellation (`cancelQueuedDownloads`) tracks the file rules, one
 * for one, because a download is simply a file that has not landed yet:
 *   - on its own it covers the item this sweep just unmonitored — the case
 *     where Sonarr grabbed something a moment before we learned it was already
 *     on streaming, and would otherwise finish fetching it;
 *   - with `purgeUnmonitoredFiles` it widens to anything left unmonitored, the
 *     same back-catalogue that switch hands to the file rules. Purging a
 *     library while its download client is still filling it back up is the
 *     case that makes this worth having.
 *
 * The one place it deliberately does **not** track them is `hasFile`. A file
 * rule needs a file to act on; a download by definition has not produced one
 * yet, and the item mid-download with nothing on disk is exactly the one worth
 * catching. So the cancellation is decided before `hasFile` gets a say, and an
 * item can be cancelled while its `deleteFile` is null.
 *
 * A **settling** item — one whose availability changed within the user's grace
 * period — is left entirely alone, purge included. A title that has just left
 * streaming is still unmonitored at that point, so a purge would delete the file
 * the sweep is about to want back.
 *
 * An **assumed** episode (`Episode.streamingInferred`, see
 * `Settings.assumeNewEpisodesStream`) is planned exactly like a confirmed one,
 * which is why nothing here asks about it. That is a deliberate choice, made by
 * the user rather than defaulted to caution: an episode the user is about to be
 * able to stream is one they want cleared like any other, and the file
 * settings above are what they use to say how far "cleared" goes. The cost of
 * a wrong guess is bounded by the assumption itself — it lapses a week after
 * airing, at which point the episode reads as not on streaming and is
 * re-monitored and searched for, so a deleted file is fetched again rather than
 * lost for good.
 */
export function planItem(
  item: {
    monitored: boolean;
    onStreaming: boolean;
    streamingUnknown: boolean;
    hasFile: boolean;
    /** Currently mid-download in the *arr queue. Absent means "not in it". */
    inQueue?: boolean;
    /** Its answer changed too recently to act on (`streamingGraceDays`). */
    settling?: boolean;
  },
  settings: {
    deleteFiles: boolean;
    purgeUnmonitoredFiles: boolean;
    cancelQueuedDownloads?: boolean;
  }
): ItemPlan {
  if (item.settling) return { monitor: "none", deleteFile: null, cancelDownload: null };

  let monitor: MonitorAction = "none";
  let monitoredAfter = item.monitored;

  if (item.monitored && item.onStreaming) {
    monitor = "unmonitor";
    monitoredAfter = false;
  } else if (!item.monitored && !item.onStreaming && !item.streamingUnknown) {
    monitor = "remonitor";
    monitoredAfter = true;
  }

  // Mirrors the file rules below, minus their `hasFile` precondition — see the
  // docblock. `monitoredAfter` is what carries the purge case: an item this
  // sweep unmonitors and one that was already unmonitored both end it that way,
  // and only the second needs `purgeUnmonitoredFiles` to be in scope.

  let cancelDownload: CancelReason | null = null;
  if (item.inQueue && settings.cancelQueuedDownloads) {
    if (monitor === "unmonitor") cancelDownload = "on streaming";
    else if (settings.purgeUnmonitoredFiles && !monitoredAfter) {
      cancelDownload = "unmonitored";
    }
  }

  if (!item.hasFile) return { monitor, deleteFile: null, cancelDownload };
  if (monitor === "unmonitor" && settings.deleteFiles) {
    return { monitor, deleteFile: "on streaming", cancelDownload };
  }
  if (settings.purgeUnmonitoredFiles && !monitoredAfter) {
    return { monitor, deleteFile: "unmonitored", cancelDownload };
  }
  return { monitor, deleteFile: null, cancelDownload };
}

/** One episode as the shared-file decision sees it. */
export interface FileHolder {
  episodeFileId: number | null;
  /** Monitored once this sweep is applied, or waiting out a grace period. */
  keep: boolean;
}

/**
 * The files a sweep must leave alone because an episode still wants them. Pure.
 *
 * A double episode is one file that two episodes point at, and each is planned
 * on its own. With one half on streaming and the other not, deleting for the
 * first destroys the second, which is then searched for and downloaded again —
 * on every sweep, if files are being purged. The same rule `planQueueRemovals`
 * applies to a season pack: a shared thing goes only when nobody wants it.
 */
export function filesStillWanted(episodes: FileHolder[]): Set<number> {
  const out = new Set<number>();
  for (const e of episodes) if (e.keep && e.episodeFileId) out.add(e.episodeFileId);
  return out;
}

/** One queue row as the removal decision sees it. */
export interface QueueCandidate {
  /** The queue record's id — what the removal endpoint takes. */
  queueId: number;
  /** The episode or movie id the row belongs to, or null if *arr can't say. */
  itemId: number | null;
  /** Rows sharing this share one download in the client. Null means its own. */
  downloadId: string | null;
  /** Whether the row is still on its way in (see `isCancellableQueueItem`). */
  cancellable: boolean;
}

/** One download a sweep is going to cancel. */
export interface QueueRemoval {
  /** Every queue row belonging to this download. */
  queueIds: number[];
  /** The episode/movie ids it would have delivered. */
  itemIds: number[];
}

/**
 * Decide which downloads to cancel, given the rows in the queue and the items
 * this sweep just unmonitored. Pure, like `planItem`, so the rule that makes it
 * safe is pinned by tests rather than by care.
 *
 * The rule that matters is the grouping. **A single download can cover several
 * episodes** — a season pack is one torrent, and Sonarr expands it into one
 * queue row per episode, all carrying the same `downloadId`. Removing any one
 * of those rows with `removeFromClient` takes the whole download with it, and
 * with it every other episode in the pack.
 *
 * So a download is cancelled only when **every** row belonging to it is being
 * unmonitored. A season pack where nine episodes are on streaming and the tenth
 * is not stays put: finishing it and deleting nine files wastes some disk, where
 * cancelling it would lose the episode the user still wants and leave nothing
 * to show a search had already found it. The next sweep purges what landed.
 *
 * Rows that are not cancellable disqualify their group for the same reason —
 * if part of a pack has already begun importing, the download is past the point
 * where dropping it is a clean cancellation.
 *
 * A row with no `downloadId` is its own group: nothing else can be riding on it.
 * A row with no `itemId` is one *arr could not attribute to a title, so it can
 * never be matched against the unmonitor set — and because it disqualifies any
 * group it appears in, an unattributable row protects the download it sits on
 * rather than exposing it.
 */
export function planQueueRemovals(
  rows: QueueCandidate[],
  unmonitoredIds: Set<number>
): QueueRemoval[] {
  // Group first, decide second: the decision is a property of the download, not
  // of the row that happened to match.
  const groups = new Map<string, QueueCandidate[]>();
  for (const row of rows) {
    const key = row.downloadId ? `d:${row.downloadId}` : `q:${row.queueId}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  const out: QueueRemoval[] = [];
  for (const group of groups.values()) {
    const wanted = group.every(
      (r) => r.cancellable && r.itemId !== null && unmonitoredIds.has(r.itemId)
    );
    if (!wanted) continue;
    out.push({
      queueIds: group.map((r) => r.queueId),
      itemIds: [...new Set(group.map((r) => r.itemId as number))],
    });
  }
  return out;
}

/** One episode as the season decision sees it, after `planItem` has spoken. */
export interface SeasonEpisode {
  seasonNumber: number;
  arrEpisodeId: number;
  /** Monitored state once this sweep's episode changes are applied. */
  monitored: boolean;
  /** No availability answer for this episode — carries no evidence either way. */
  streamingUnknown: boolean;
  /** Null when Sonarr has no announced date — treated as "not aired yet". */
  airDateUtc: Date | null;
}

/** A season flag this sweep should bring into line with its episodes. */
export interface SeasonPlan {
  seasonNumber: number;
  /** What to write to Sonarr's season flag. */
  monitored: boolean;
  /**
   * Episodes whose settled state is the *opposite* of `monitored`. Writing the
   * season flattens every episode in it to `monitored`, so these have to be set
   * back immediately afterwards or the write undoes the sweep's own decisions.
   */
  correct: number[];
}

/**
 * Decide which season flags to write. Pure, like `planItem`, so the matrix is
 * unit-testable without a Sonarr.
 *
 * Sonarr keeps a monitored flag on the season as well as on each episode, and
 * the episode endpoint does not touch it — so a sweep that unmonitors episodes
 * leaves the two disagreeing. That is not merely cosmetic: the season flag is
 * what a newly aired episode inherits when Sonarr refreshes the series, so the
 * disagreement decides whether the season quietly starts collecting episodes
 * again.
 *
 * **Unmonitor** a season when:
 *   - it has at least one episode that has **aired** and that the provider
 *     actually answered for — a season carrying no evidence must never be
 *     marked on the strength of that absence; and
 *   - every such episode is unmonitored once this sweep is applied.
 *
 * Two kinds of episode are deliberately ignored rather than required to be
 * unmonitored, and for the same reason: neither carries evidence.
 *
 * *Unaired* ones sit monitored precisely so Sonarr grabs them, so waiting for
 * those would mean a currently-airing season could never qualify — the case the
 * user hits most, because it is the one Sonarr keeps adding episodes to.
 *
 * *Unknown* ones are episodes the provider said nothing about. Watchmode
 * collapses a multi-part finale into a single record, so Sonarr's trailing part
 * number matches nothing — and counting that silence as "not on streaming"
 * denied entire seasons over one episode the provider had simply never listed.
 * Both are put back by `correct` after the season write, so ignoring them here
 * costs the episode nothing.
 *
 * **Monitor** a season that ends the sweep holding any monitored episode. That
 * covers the show which has left streaming and had its episodes re-monitored,
 * but it is deliberately not limited to it: the flag is meant to describe the
 * episodes, so a season holding something monitored is monitored however it got
 * that way. Hand-set monitoring is not a reason to hold back — `planItem`
 * already re-monitors an episode the user unmonitored by hand, and `ss-skip` is
 * how a title opts out of all of it.
 *
 * The unmonitor rule wins when both fit, which happens when a still-streaming
 * season has unaired episodes left monitored. Nothing is lost by that: Sonarr
 * grabs an episode on its own monitored flag, not its season's, so those are
 * still picked up — and letting the two rules alternate would flip the flag on
 * every sweep.
 *
 * Season 0 is never considered: sync drops specials from the snapshot, so
 * "every aired episode is unmonitored" would be vacuously true for a season we
 * hold no episodes of. The `> 0` test is what stops that becoming an unmonitor.
 */
export function planSeasons(episodes: SeasonEpisode[], now: Date): SeasonPlan[] {
  // An episode only speaks to whether a season is spent if it has aired *and*
  // the provider answered for it. Everything else is silence.
  const speaks = (e: SeasonEpisode) =>
    !e.streamingUnknown && e.airDateUtc !== null && e.airDateUtc.getTime() <= now.getTime();

  const bySeason = new Map<number, SeasonEpisode[]>();
  for (const ep of episodes) {
    if (ep.seasonNumber <= 0) continue;
    const list = bySeason.get(ep.seasonNumber);
    if (list) list.push(ep);
    else bySeason.set(ep.seasonNumber, [ep]);
  }

  const plans: SeasonPlan[] = [];
  for (const [seasonNumber, eps] of bySeason) {
    const aired = eps.filter(speaks);
    const spent = aired.length > 0 && !aired.some((e) => e.monitored);
    const monitored = spent ? false : eps.some((e) => e.monitored) ? true : null;
    if (monitored === null) continue;
    plans.push({
      seasonNumber,
      monitored,
      correct: eps.filter((e) => e.monitored !== monitored).map((e) => e.arrEpisodeId),
    });
  }
  // Sorted so the run log reads in season order rather than snapshot order.
  return plans.sort((a, b) => a.seasonNumber - b.seasonNumber);
}

/** Sonarr's series status for a show that will not produce more episodes. */
const ENDED = "ended";

/**
 * Decide the series' own monitored flag from the seasons it will end up with.
 * Null means leave it alone. Pure, so the rule is testable without a Sonarr.
 *
 * A series flag sits above the season flags and is the one Sonarr checks first:
 * an unmonitored series is never grabbed for, whatever its episodes say. So the
 * two directions are deliberately not symmetric.
 *
 * **Off** takes both a spent library *and* a show that has finished. Every
 * season being unmonitored says the user already streams what exists; `ended`
 * says nothing more is coming, so there is no future episode the flag would
 * have to be monitored to catch. A *continuing* show in the same state keeps
 * its flag, because next season is exactly what it is for.
 *
 * **On** takes only a monitored season, with no status test. A show that leaves
 * streaming has its seasons turned back on by `planSeasons`, and leaving the
 * series flag off would silently stop every one of those grabs — the trap this
 * direction exists to close. Status has no bearing on it: an ended show can be
 * wanted again just as easily as a continuing one.
 *
 * Specials count. Sync never records season 0's episodes, so `planSeasons`
 * cannot speak for it, but Sonarr still reports its flag — and a user who
 * monitors specials wants specials, which unmonitoring the series would stop.
 * Reading the whole seasons array as Sonarr gives it is what keeps that intact.
 */
export function planSeriesMonitored(
  status: string | undefined,
  seasons: { monitored: boolean }[]
): boolean | null {
  if (seasons.some((s) => s.monitored)) return true;
  // No seasons at all is not evidence of a spent library — it is a series
  // Sonarr has not finished building yet.
  if (!seasons.length) return null;
  return status?.toLowerCase() === ENDED ? false : null;
}

/** One episode as the end-of-run search sees it. */
export interface SearchEpisode extends SearchHistory {
  arrEpisodeId: number;
  seasonNumber: number;
  monitored: boolean;
  hasFile: boolean;
  /** Null when Sonarr has no announced date — treated as "not aired yet". */
  airDateUtc: Date | null;
}

/** One indexer query the end-of-run search wants to make. */
export interface Search {
  /** What to hand the *arr: a whole season, one episode or one movie. */
  kind: "season" | "episode" | "movie";
  /** Sonarr's series id, or Radarr's movie id. */
  arrId: number;
  /** Seasons only. */
  seasonNumber?: number;
  /** The *arr ids of the missing items it covers. */
  itemIds: number[];
  /** When it was last searched for; null if any of it never has been. */
  lastSearchedAt: Date | null;
  /** Holds something re-monitored and not yet searched for. */
  first: boolean;
}

/** How a sweep's search history is stored on a row. */
export interface SearchHistory {
  lastSearchedAt?: Date | null;
  searchFirst?: boolean;
}

/** Combine the histories of the items one search covers. */
function searchHistory(items: SearchHistory[]): Pick<Search, "lastSearchedAt" | "first"> {
  let oldest: Date | null = null;
  let never = false;
  for (const { lastSearchedAt } of items) {
    if (!lastSearchedAt) never = true;
    else if (!oldest || lastSearchedAt < oldest) oldest = lastSearchedAt;
  }
  return { lastSearchedAt: never ? null : oldest, first: items.some((i) => !!i.searchFirst) };
}

/**
 * Choose which searches this sweep makes, given one list per connection. Pure.
 *
 * `limit` counts indexer queries, because that is what an indexer limits: a
 * season of twenty episodes costs the same one query as a film. It is shared by
 * every connection, since they usually sit in front of the same indexers.
 *
 * With a limit, the order is what makes it a queue rather than a wall. Taking
 * the first N in library order would ask for the same N on every sweep and never
 * reach the rest, so the searches go least recently made first:
 *
 *   1. anything just re-monitored — it has left streaming, so the user can no
 *      longer watch it, and it must not wait behind an old backlog;
 *   2. what has never been searched for;
 *   3. the rest, longest ago first.
 *
 * Ties are broken by position within each connection, which alternates between
 * them; otherwise a large Sonarr backlog would hold every movie up behind it.
 *
 * Without a limit everything is searched, in library order.
 */
export function takeSearches(perConnection: Search[][], limit: number): Search[][] {
  if (limit <= 0) return perConnection;
  // Never searched sorts as the beginning of time, ahead of any real date.
  const age = (s: Search) => s.lastSearchedAt?.getTime() ?? 0;
  const order = (a: Search, b: Search) => Number(b.first) - Number(a.first) || age(a) - age(b);

  const queue = perConnection
    .flatMap((list, conn) =>
      [...list].sort(order).map((search, position) => ({ search, conn, position }))
    )
    .sort((a, b) => order(a.search, b.search) || a.position - b.position)
    .slice(0, limit);
  return perConnection.map((_, conn) => queue.filter((q) => q.conn === conn).map((q) => q.search));
}

/**
 * Decide how to search the episodes a sweep leaves monitored.
 *
 * `EpisodeSearch` costs **one indexer query per id** — Sonarr's handler loops
 * over `episodeIds` and searches each separately — so handing it every
 * monitored episode in a library asks the indexers for tens of thousands of
 * queries in one go, however few commands they are batched into. That is not a
 * search an indexer will serve; it is a search that gets the user rate-limited.
 * Two filters and one grouping rule cut it down.
 *
 * **Episodes that already have a file are not searched.** For those a search
 * can only find an upgrade, and "go and get what is no longer on streaming" is
 * not an upgrade run — Sonarr does upgrades on its own schedule, via
 * `CutoffUnmetEpisodeSearch`. On a settled library this removes almost the
 * whole list, and it is the single biggest saving here.
 *
 * **Unaired episodes are not searched either**, reading `airDateUtc` exactly as
 * `planSeasons` does. Nothing exists to find yet, and Sonarr's own RSS sync
 * picks the episode up when it airs.
 *
 * What survives is grouped by season, and a season is searched **as a season
 * only when every episode of it is monitored**. That is stricter than Sonarr's
 * own bulk search, which groups whenever a season contributes more than one
 * episode, and the extra condition is the load-bearing part: monitoring gates
 * *grabbing*, not *importing*, so a season pack accepted for a half-monitored
 * season is imported in full — including the episodes this sweep unmonitored
 * and deleted **because they are on streaming**. Grouping on Sonarr's rule
 * would hand back the library the sweep had just cleared. A mixed season
 * therefore falls back to episode ids, which name exactly what may be fetched.
 *
 * A season contributing a single episode stays an episode search too: one query
 * either way, and the narrower one cannot pull in a pack.
 *
 * Season 0 never reaches this — sync drops specials before they are recorded.
 */
export function planEpisodeSearch(
  series: { arrId: number; episodes: SearchEpisode[] }[],
  now: Date
): Search[] {
  const hasAired = (e: SearchEpisode) =>
    e.airDateUtc !== null && e.airDateUtc.getTime() <= now.getTime();

  const out: Search[] = [];

  for (const { arrId, episodes } of series) {
    const bySeason = new Map<number, SearchEpisode[]>();
    for (const ep of episodes) {
      const list = bySeason.get(ep.seasonNumber);
      if (list) list.push(ep);
      else bySeason.set(ep.seasonNumber, [ep]);
    }

    // Season order, so the commands and the run log follow the show.
    for (const [seasonNumber, eps] of [...bySeason.entries()].sort(([a], [b]) => a - b)) {
      const wanted = eps.filter((e) => e.monitored && !e.hasFile && hasAired(e));
      if (wanted.length > 1 && eps.every((e) => e.monitored)) {
        const itemIds = wanted.map((e) => e.arrEpisodeId);
        out.push({ kind: "season", arrId, seasonNumber, itemIds, ...searchHistory(wanted) });
      } else {
        for (const e of wanted) {
          out.push({ kind: "episode", arrId, itemIds: [e.arrEpisodeId], ...searchHistory([e]) });
        }
      }
    }
  }
  return out;
}

/**
 * A batch of files queued for deletion, so the *arr call can be made once for
 * the whole set instead of once per title.
 */
interface PendingFileDelete {
  /** MediaItem row id, updated once the delete succeeds. */
  rowId: number;
  /** Radarr movieFileId or Sonarr episodeFileId. */
  fileId: number;
  label: string;
  reason: DeleteReason;
  /** Bytes the deletion frees, 0 when unknown. */
  size: number;
}

/** Split a list into fixed-size chunks so request payloads stay reasonable. */
function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Ids per bulk *arr request. */
const BATCH = 200;

/**
 * How many downloads one cancellation request may carry.
 *
 * Far smaller than `BATCH` because the work is a different shape. The other
 * batched calls hand the *arr a list and let it do one database write; a queue
 * removal makes it loop **serially**, calling out to the download client once
 * per distinct download. So the request's cost scales with the batch, and a
 * library-wide purge — which can queue up hundreds of cancellations at once —
 * turned a single 200-wide batch into a request no timeout would survive.
 *
 * Sizing is by *download*, not by queue row: Sonarr and Radarr both de-duplicate
 * the ids by download id before removing, so the fifteen rows of a season pack
 * cost one round trip between them, not fifteen.
 */
const QUEUE_BATCH = 20;

/**
 * Read a connection's download queue, or nothing when cancellation is off.
 *
 * Skipping the call when the setting is off keeps a sweep's cost exactly where
 * it was for everyone who has not asked for this. When it is on, the cost is
 * one local *arr request per connection — a targeted sweep narrows it to the
 * titles it is about, so the webhook path stays as cheap as it was.
 *
 * A failure here is recorded rather than thrown: the sweep's own job is to
 * unmonitor, and losing the queue must not stop it. `errors.attempt` still ends
 * the run FAILED, which is right — the admin asked for downloads to be
 * cancelled and they were not.
 */
async function readQueue(
  client: { getQueue(ids?: number[]): Promise<ArrQueueItem[]> },
  conn: { name: string },
  enabled: boolean,
  errors: ErrorCollector,
  arrIds?: number[]
): Promise<ArrQueueItem[]> {
  if (!enabled) return [];
  const rows = await errors.attempt(`[${conn.name}] read download queue`, () =>
    client.getQueue(arrIds)
  );
  return rows ?? [];
}

/** Turn *arr queue rows into the shape `planQueueRemovals` decides on. */
function toQueueCandidates(
  rows: ArrQueueItem[],
  itemIdOf: (row: ArrQueueItem) => number | null | undefined
): QueueCandidate[] {
  return rows.map((row) => ({
    queueId: row.id,
    itemId: itemIdOf(row) ?? null,
    downloadId: row.downloadId ?? null,
    cancellable: isCancellableQueueItem(row),
  }));
}

/**
 * Cancel the downloads a sweep's unmonitor decisions have orphaned.
 *
 * Shared by both sweeps: only the id on the queue row and the label differ.
 * Logs in a dry-run and acts otherwise, so a preview reports the cancellations
 * it would make instead of quietly omitting the one destructive step it has.
 *
 * **Call this after the unmonitor write, never before.** Sonarr and Radarr
 * decide whether to go looking for a replacement from the monitored flag as it
 * stands when the queue row disappears; cancelling first leaves a window where
 * re-grabbing the title is the correct thing for them to do. `skipRedownload`
 * on the request covers the same ground, and the order costs nothing.
 */
async function cancelDownloads(
  client: { removeFromQueue(ids: number[], removeFromClient: boolean): Promise<unknown> },
  conn: { name: string },
  candidates: QueueCandidate[],
  cancelIds: Map<number, CancelReason>,
  labelOf: (itemId: number) => string,
  /** The stored `streamingInfo` of an item cancelled for being on streaming. */
  streamingInfoOf: (itemId: number) => unknown,
  dryRun: boolean,
  counts: RunCounts,
  push: Push,
  errors: ErrorCollector,
  checkAbort: CheckAbort
) {
  if (!cancelIds.size) return;
  const removals = planQueueRemovals(candidates, new Set(cancelIds.keys()));

  for (const removal of removals) {
    const what = removal.itemIds.map(labelOf).join(", ");
    // One download can cover episodes cancelled for different reasons — some
    // on streaming, some merely left unmonitored — so the log says which apply
    // rather than picking one and being wrong about the rest. "On streaming"
    // goes last so the services after it cannot be read as another reason, and
    // they come only from the episodes that are cancelled on that ground.
    const streaming = removal.itemIds.filter((id) => cancelIds.get(id) === "on streaming");
    const why = [
      ...(streaming.length < removal.itemIds.length ? ["unmonitored"] : []),
      ...(streaming.length
        ? [describeReason("on streaming", streaming.map(streamingInfoOf))]
        : []),
    ].join(", ");
    push(
      "action",
      `[${conn.name}] ${dryRun ? "Would cancel" : "Cancel"} the download of ${what} ` +
        `and remove it from the download client (${why}).`
    );
    // A dry-run's count is the whole of its answer, so it is taken here. A live
    // run's is taken once the request has actually landed — counting up front
    // had a run whose every removal timed out still reporting them all as
    // cancelled, which is the one thing the run log must never do.
    if (dryRun) counts.cancelledDownloads++;
  }
  if (dryRun || !removals.length) return;

  for (const batch of chunk(removals, QUEUE_BATCH)) {
    // Between batches, matching every other apply step: one call plus nothing
    // to record locally, since the queue is *arr's state and not part of the
    // snapshot this database keeps.
    await checkAbort();
    const queueIds = batch.flatMap((r) => r.queueIds);
    await errors.attempt(`[${conn.name}] cancel ${batch.length} download(s)`, async () => {
      await client.removeFromQueue(queueIds, true);
      counts.cancelledDownloads += batch.length;
    });
  }
}

async function sweepRadarr(
  conn: { id: number; name: string; baseUrl: string; apiKey: string },
  settings: {
    deleteFiles: boolean;
    removeMissingTmdbMovies: boolean;
    purgeUnmonitoredFiles: boolean;
    cancelQueuedDownloads: boolean;
    streamingGraceDays: number;
  },
  { dryRun, counts, push, errors }: SweepPass,
  checkAbort: CheckAbort,
  arrIds?: number[]
) {
  const client = new RadarrClient(conn.baseUrl, conn.apiKey);
  const movies = await prisma.mediaItem.findMany({
    where: { connectionId: conn.id, type: "MOVIE", skipped: false, ...arrIdFilter(arrIds) },
  });

  // Read before planning: `planItem` needs to know which titles are mid-download
  // to decide, and in a dry-run that is the difference between reporting the
  // cancellation and staying silent about it.
  const queue = await readQueue(
    client,
    conn,
    settings.cancelQueuedDownloads,
    errors,
    arrIds
  );
  const queued = new Set(queue.map((q) => q.movieId).filter((id): id is number => !!id));
  const titleByArrId = new Map(movies.map((m) => [m.arrId, m.title]));
  const infoByArrId = new Map(movies.map((m) => [m.arrId, m.streamingInfo]));

  // Decide everything first, then act in batches. Planning is pure and cannot
  // fail, so a Radarr outage can only cost us the apply step — never leave the
  // library half-planned.
  const toUnmonitor: { rowId: number; arrId: number; title: string }[] = [];
  const toRemonitor: { rowId: number; arrId: number; title: string }[] = [];
  const filesToDelete: (PendingFileDelete & { arrId: number })[] = [];
  const missingFileId: { rowId: number; arrId: number; title: string; size: number }[] = [];
  const now = new Date();
  let settling = 0;
  /** Radarr ids whose in-progress download this sweep is cancelling, and why. */
  const cancelIds = new Map<number, CancelReason>();

  for (const m of movies) {
    await checkAbort();
    // Case 0: TMDB no longer knows this id, so we can never manage the title.
    // Remove it from Radarr (media files are kept) when enabled.
    if (m.tmdbMissing) {
      if (!settings.removeMissingTmdbMovies) {
        push("warn", `[${conn.name}] "${m.title}" is missing from TMDB; leaving it in Radarr.`);
        continue;
      }
      push(
        "action",
        `[${conn.name}] ${dryRun ? "Would remove" : "Remove"} movie "${m.title}" from Radarr ` +
          `(TMDB id ${m.tmdbId ?? "?"} no longer exists).`
      );
      counts.removedMovies++;
      if (!dryRun) {
        // Removals stay one-at-a-time: they are rare, and isolating them means a
        // single stubborn title cannot block the others.
        await errors.attempt(`[${conn.name}] remove "${m.title}"`, async () => {
          await client.deleteMovie(m.arrId);
          await prisma.mediaItem.delete({ where: { id: m.id } });
        });
      }
      continue;
    }

    const waiting = isSettling(m.answerChangedAt, settings.streamingGraceDays, now);
    if (waiting) settling++;
    const plan = planItem({ ...m, inQueue: queued.has(m.arrId), settling: waiting }, settings);
    const entry = { rowId: m.id, arrId: m.arrId, title: m.title };

    // Outside the monitoring branches: with `purgeUnmonitoredFiles` on, a title
    // that is already unmonitored is in scope for cancellation while needing no
    // monitoring change at all.
    if (plan.cancelDownload) cancelIds.set(m.arrId, plan.cancelDownload);

    if (plan.monitor === "unmonitor") {
      push(
        "action",
        `[${conn.name}] Unmonitor movie "${m.title}" ` +
          `(${describeReason("on streaming", [m.streamingInfo])}).`
      );
      counts.unmonitoredMovies++;
      toUnmonitor.push(entry);
    } else if (plan.monitor === "remonitor") {
      push("action", `[${conn.name}] Re-monitor movie "${m.title}" (left streaming).`);
      counts.remonitoredMovies++;
      toRemonitor.push(entry);
    }

    // Monitoring is never changed for a purge: the title is already unmonitored,
    // so only the file goes.
    if (plan.deleteFile) {
      push(
        "action",
        `[${conn.name}] ${dryRun ? "Would delete" : "Delete"} file for "${m.title}" ` +
          `(${describeReason(plan.deleteFile, [m.streamingInfo])}).`
      );
      const size = m.sizeOnDisk ?? 0;
      if (dryRun) {
        counts.deletedFiles++;
        counts.reclaimedBytes += size;
      } else if (m.movieFileId) {
        filesToDelete.push({
          rowId: m.id,
          arrId: m.arrId,
          size,
          fileId: m.movieFileId,
          label: m.title,
          reason: plan.deleteFile,
        });
      } else {
        // Rows synced before movieFileId existed, or a movie whose file Radarr
        // did not report. Resolved individually, once the unmonitor has landed.
        missingFileId.push({ ...entry, size });
      }
    }
  }

  logSettling(conn, settling, "movie", push);

  // Unmonitor first, then cancel — see `cancelDownloads` for why the order is
  // load-bearing. The cancellation runs in a dry-run too, where it only reports.
  //
  // A movie Radarr refused to unmonitor keeps its file and its download. Still
  // monitored, it would be fetched again the moment either disappeared.
  let stillMonitored = new Set<number>();
  if (!dryRun) {
    stillMonitored = await applyRadarrMonitoring(
      client,
      conn,
      toUnmonitor,
      false,
      errors,
      checkAbort
    );
    for (const id of stillMonitored) cancelIds.delete(id);
    if (stillMonitored.size) {
      push(
        "warn",
        `[${conn.name}] Left the files and downloads of ${stillMonitored.size} movie(s) alone, ` +
          `because they could not be unmonitored.`
      );
    }
  }
  await cancelDownloads(
    client,
    conn,
    toQueueCandidates(queue, (q) => q.movieId),
    cancelIds,
    (id) => `"${titleByArrId.get(id) ?? `movie ${id}`}"`,
    (id) => infoByArrId.get(id),
    dryRun,
    counts,
    push,
    errors,
    checkAbort
  );

  if (dryRun) return;

  await applyRadarrMonitoring(client, conn, toRemonitor, true, errors, checkAbort);

  const deletable = filesToDelete.filter((f) => !stillMonitored.has(f.arrId));
  for (const batch of chunk(deletable, BATCH)) {
    await checkAbort();
    await errors.attempt(`[${conn.name}] delete ${batch.length} movie file(s)`, async () => {
      await client.deleteMovieFiles(batch.map((f) => f.fileId));
      await prisma.mediaItem.updateMany({
        where: { id: { in: batch.map((f) => f.rowId) } },
        data: { hasFile: false, movieFileId: null, sizeOnDisk: null },
      });
      counts.deletedFiles += batch.length;
      counts.reclaimedBytes += batch.reduce((n, f) => n + f.size, 0);
    });
  }

  const unresolved = missingFileId.filter((m) => !stillMonitored.has(m.arrId));
  for (const m of unresolved) {
    await checkAbort();
    await errors.attempt(`[${conn.name}] delete file for "${m.title}"`, async () => {
      const movie = await client.getMovie(m.arrId);
      const fileId = movie?.movieFile?.id;
      if (!fileId) {
        push("warn", `[${conn.name}] No file id found for "${m.title}"; skipped delete.`);
        return;
      }
      await client.deleteMovieFile(fileId);
      await prisma.mediaItem.update({
        where: { id: m.rowId },
        data: { hasFile: false, movieFileId: null, sizeOnDisk: null },
      });
      counts.deletedFiles++;
      counts.reclaimedBytes += movie.movieFile?.size ?? m.size;
    });
  }

  if (unresolved.length) {
    push(
      "info",
      `[${conn.name}] ${unresolved.length} movie(s) had no cached file id and were ` +
        `resolved individually; the next sync records them.`
    );
  }
}

/** Say what a grace period is holding back, so a quiet sweep explains itself. */
function logSettling(conn: { name: string }, count: number, what: string, push: Push) {
  if (!count) return;
  push(
    "info",
    `[${conn.name}] ${count} ${what}(s) changed availability recently and are being left alone ` +
      `until the grace period is over.`
  );
}

/**
 * Apply one monitoring state to a set of movies, in batches. Returns the Radarr
 * ids it could *not* change, since what follows an unmonitor depends on it
 * having happened.
 */
async function applyRadarrMonitoring(
  client: RadarrClient,
  conn: { name: string },
  items: { rowId: number; arrId: number }[],
  monitored: boolean,
  errors: ErrorCollector,
  checkAbort: CheckAbort
): Promise<Set<number>> {
  const failed = new Set<number>();
  const verb = monitored ? "re-monitor" : "unmonitor";
  for (const batch of chunk(items, BATCH)) {
    // Between batches, never inside one: a batch is a single Radarr call plus
    // the snapshot write that records it, and stopping between those two would
    // leave the database describing a library it no longer matches.
    await checkAbort();
    const done = await errors.attempt(`[${conn.name}] ${verb} ${batch.length} movie(s)`, async () => {
      await client.setMoviesMonitored(
        batch.map((m) => m.arrId),
        monitored
      );
      await prisma.mediaItem.updateMany({
        where: { id: { in: batch.map((m) => m.rowId) } },
        data: { monitored, searchFirst: monitored },
      });
      return true;
    });
    if (!done) for (const m of batch) failed.add(m.arrId);
  }
  return failed;
}

async function sweepSonarr(
  conn: { id: number; name: string; baseUrl: string; apiKey: string },
  settings: {
    deleteFiles: boolean;
    purgeUnmonitoredFiles: boolean;
    cancelQueuedDownloads: boolean;
    streamingGraceDays: number;
  },
  { dryRun, preview, counts, push, errors }: SweepPass,
  checkAbort: CheckAbort,
  arrIds?: number[]
) {
  const client = new SonarrClient(conn.baseUrl, conn.apiKey);
  // Select rather than include: `include: { episodes: true }` pulls every
  // column of every episode, and `streamingInfo` is a JSON blob per episode —
  // a six-figure episode table arrives in memory in one go, almost all of it
  // for fields the sweep never reads. The decision only needs planItem's four
  // flags plus the ids used to act on them. (lib/sync.ts and searchSonarr both
  // avoid the eager join for the same reason.)
  const series = await prisma.mediaItem.findMany({
    where: { connectionId: conn.id, type: "TV", skipped: false, ...arrIdFilter(arrIds) },
    select: {
      id: true,
      arrId: true,
      title: true,
      monitored: true,
      episodes: {
        select: {
          id: true,
          arrEpisodeId: true,
          seasonNumber: true,
          episodeNumber: true,
          episodeFileId: true,
          airDateUtc: true,
          monitored: true,
          hasFile: true,
          onStreaming: true,
          streamingUnknown: true,
          streamingInferred: true,
          answerChangedAt: true,
        },
      },
    },
  });

  // A show Sonarr has only just added often has no episode list yet — the
  // refresh that builds it runs on Sonarr's own schedule. Saying so beats a
  // silent no-op, because the next full sweep is what will actually cover it.
  if (arrIds) {
    for (const s of series) {
      if (!s.episodes.length) {
        push(
          "warn",
          `[${conn.name}] "${s.title}" has no episodes in Sonarr yet, so there is nothing to ` +
            `sweep. It will be covered by the next full sweep.`
        );
      }
    }
  }

  // One read for the connection, not one per series: the queue is a single list
  // and a library-wide sweep would otherwise ask for it hundreds of times.
  const queue = await readQueue(
    client,
    conn,
    settings.cancelQueuedDownloads,
    errors,
    arrIds
  );
  const queuedEpisodes = new Set(
    queue.map((q) => q.episodeId).filter((id): id is number => !!id)
  );
  const queueCandidates = toQueueCandidates(queue, (q) => q.episodeId);

  const now = new Date();
  let settling = 0;

  for (const s of series) {
    // One series is one unit of work: it is planned, applied and has its season
    // flags reconciled before the next one starts, so this is the point where
    // stopping leaves nothing half-done.
    await checkAbort();
    const toUnmonitor: number[] = [];
    /** Of `toUnmonitor`, how many are on an assumption, for the run log. */
    let assumedUnmonitors = 0;
    const toRemonitor: number[] = [];
    /** One entry per episode, so episodes sharing a file repeat its id. */
    let filesToDelete: (Omit<PendingFileDelete, "rowId" | "size"> & { arrEpisodeId: number })[] =
      [];
    /** Every episode with a file, for `filesStillWanted`. */
    const holders: (FileHolder & { arrEpisodeId: number })[] = [];
    const seasonEpisodes: SeasonEpisode[] = [];
    /** Sonarr episode ids whose download this sweep is cancelling, and why. */
    const cancelIds = new Map<number, CancelReason>();
    const labels = new Map<number, string>();

    for (const ep of s.episodes) {
      // An assumption is exempt: it exists to act before Watchmode has answered,
      // and waiting for its answer to settle would be waiting for nothing.
      const waiting =
        !ep.streamingInferred &&
        isSettling(ep.answerChangedAt, settings.streamingGraceDays, now);
      if (waiting) settling++;
      const plan = planItem(
        { ...ep, inQueue: queuedEpisodes.has(ep.arrEpisodeId), settling: waiting },
        settings
      );
      const monitoredAfter =
        plan.monitor === "none" ? ep.monitored : plan.monitor === "remonitor";
      holders.push({
        arrEpisodeId: ep.arrEpisodeId,
        episodeFileId: ep.episodeFileId,
        keep: monitoredAfter || waiting,
      });

      if (plan.monitor === "unmonitor") {
        toUnmonitor.push(ep.arrEpisodeId);
        if (ep.streamingInferred) assumedUnmonitors++;
      } else if (plan.monitor === "remonitor") toRemonitor.push(ep.arrEpisodeId);

      if (plan.cancelDownload) {
        cancelIds.set(ep.arrEpisodeId, plan.cancelDownload);
        labels.set(
          ep.arrEpisodeId,
          `"${s.title}" S${ep.seasonNumber}E${ep.episodeNumber}`
        );
      }

      seasonEpisodes.push({
        seasonNumber: ep.seasonNumber,
        arrEpisodeId: ep.arrEpisodeId,
        // The state this sweep is steering the episode towards, not the one it
        // is in — the season question is "what will this season look like when
        // the sweep is done", and in a dry-run that is the whole answer.
        monitored: monitoredAfter,
        streamingUnknown: ep.streamingUnknown,
        airDateUtc: ep.airDateUtc,
      });

      if (plan.deleteFile && ep.episodeFileId) {
        filesToDelete.push({
          arrEpisodeId: ep.arrEpisodeId,
          fileId: ep.episodeFileId,
          label: `${s.title} S${ep.seasonNumber}E${ep.episodeNumber}`,
          reason: plan.deleteFile,
        });
      }
    }

    // The matched services, for the log lines below. Read here rather than in
    // the select above, which leaves `streamingInfo` out on purpose: only the
    // episodes being unmonitored are ever reported as on streaming, so a series
    // with nothing to do costs no query and the rest of the library's blobs
    // never reach memory.
    const infoByEpisode = new Map<number, unknown>();
    if (toUnmonitor.length) {
      const rows = await prisma.episode.findMany({
        where: { mediaId: s.id, arrEpisodeId: { in: toUnmonitor } },
        select: { arrEpisodeId: true, streamingInfo: true },
      });
      for (const row of rows) infoByEpisode.set(row.arrEpisodeId, row.streamingInfo);
    }

    if (toUnmonitor.length) {
      push(
        "action",
        `[${conn.name}] Unmonitor ${toUnmonitor.length} episode(s) of "${s.title}" ` +
          `(${describeReason("on streaming", infoByEpisode.values())}` +
          (assumedUnmonitors
            ? `; ${assumedUnmonitors} newly aired, assumed until Watchmode lists them`
            : "") +
          `).`
      );
      counts.unmonitoredEps += toUnmonitor.length;
      if (!dryRun) {
        const done = await errors.attempt(`[${conn.name}] unmonitor episodes of "${s.title}"`, async () => {
          await client.setEpisodeMonitored(toUnmonitor, false);
          await prisma.episode.updateMany({
            where: { mediaId: s.id, arrEpisodeId: { in: toUnmonitor } },
            data: { monitored: false },
          });
          return true;
        });
        if (!done) {
          // Still monitored, so everything that assumed otherwise is off: a file
          // or download removed now would only be fetched again.
          const failed = new Set(toUnmonitor);
          for (const id of failed) cancelIds.delete(id);
          for (const h of holders) if (failed.has(h.arrEpisodeId)) h.keep = true;
          for (const e of seasonEpisodes) if (failed.has(e.arrEpisodeId)) e.monitored = true;
          push(
            "warn",
            `[${conn.name}] Left the files and downloads of ${failed.size} episode(s) of ` +
              `"${s.title}" alone, because they could not be unmonitored.`
          );
        }
      }
    }

    // Straight after the unmonitor write — see `cancelDownloads`. The whole
    // connection's queue rows are handed over, not just this series': a download
    // is only cancelled when every episode riding on it is in `cancelIds`, and
    // that test has to see the rows belonging to other series to be able to fail.
    await cancelDownloads(
      client,
      conn,
      queueCandidates,
      cancelIds,
      (id) => labels.get(id) ?? `episode ${id}`,
      (id) => infoByEpisode.get(id),
      dryRun,
      counts,
      push,
      errors,
      checkAbort
    );

    const wanted = filesStillWanted(holders);
    const kept = filesToDelete.filter((f) => wanted.has(f.fileId));
    filesToDelete = filesToDelete.filter((f) => !wanted.has(f.fileId));
    for (const f of kept) {
      push(
        "info",
        `[${conn.name}] Keeping the file for ${f.label}: an episode that is still wanted uses it.`
      );
    }

    for (const f of filesToDelete) {
      push(
        "action",
        `[${conn.name}] ${dryRun ? "Would delete" : "Delete"} file for ${f.label} ` +
          `(${describeReason(f.reason, [infoByEpisode.get(f.arrEpisodeId)])}).`
      );
    }
    // Per file, not per episode: a double episode is one file that two or more
    // episodes point at. Sonarr looks the ids up and rejects the *whole* batch
    // unless it finds exactly as many rows as it was sent ("Expected query to
    // return 200 rows but returned 197"), so a repeated id meant none of the
    // files went. De-duplicated before chunking, or the two halves of a pair
    // could land in different batches and the second would name a deleted file.
    const fileIds = [...new Set(filesToDelete.map((f) => f.fileId))];
    const sizes =
      fileIds.length && !preview ? await episodeFileSizes(client, s.arrId) : new Map<number, number>();
    const sizeOf = (ids: number[]) => ids.reduce((n, id) => n + (sizes.get(id) ?? 0), 0);
    if (dryRun) {
      counts.deletedFiles += fileIds.length;
      counts.reclaimedBytes += sizeOf(fileIds);
    } else {
      for (const batch of chunk(fileIds, BATCH)) {
        await errors.attempt(
          `[${conn.name}] delete ${batch.length} episode file(s) of "${s.title}"`,
          async () => {
            await client.deleteEpisodeFiles(batch);
            // Matched on the file rather than on the episodes that asked for
            // its deletion, so every episode sharing it is recorded as without
            // one — including any this sweep was not deleting for.
            await prisma.episode.updateMany({
              where: { mediaId: s.id, episodeFileId: { in: batch } },
              data: { hasFile: false, episodeFileId: null },
            });
            counts.deletedFiles += batch.length;
            counts.reclaimedBytes += sizeOf(batch);
          }
        );
      }
    }

    if (toRemonitor.length) {
      push("action", `[${conn.name}] Re-monitor ${toRemonitor.length} episode(s) of "${s.title}" (left streaming).`);
      counts.remonitoredEps += toRemonitor.length;
      if (!dryRun) {
        await errors.attempt(`[${conn.name}] re-monitor episodes of "${s.title}"`, async () => {
          await client.setEpisodeMonitored(toRemonitor, true);
          await prisma.episode.updateMany({
            where: { mediaId: s.id, arrEpisodeId: { in: toRemonitor } },
            data: { monitored: true, searchFirst: true },
          });
        });
      }
    }

    // Last, so it sees the episode state this sweep just settled on. A series
    // with no episodes is skipped entirely rather than read: Sonarr has not
    // built its list yet, so every flag above it would be decided on nothing.
    if (s.episodes.length && !preview) {
      await errors.attempt(`[${conn.name}] update seasons of "${s.title}"`, () =>
        reconcileSeasons(client, conn, s, planSeasons(seasonEpisodes, now), dryRun, push)
      );
    }
  }
  logSettling(conn, settling, "episode", push);
}

/**
 * Size of each file of one series, by file id.
 *
 * One local Sonarr call, and only for a series losing files. A failure costs the
 * run nothing but the figure, so it is not recorded as an error.
 */
async function episodeFileSizes(client: SonarrClient, arrId: number): Promise<Map<number, number>> {
  try {
    const files = await client.getEpisodeFiles(arrId);
    return new Map((files ?? []).map((f) => [f.id, f.size ?? 0]));
  } catch {
    return new Map();
  }
}

/** Why a season flag is being written, for the run log. */
const SEASON_REASON = {
  false: "every aired episode is unmonitored",
  true: "it still holds monitored episodes",
} as const;

/** Why the series' own flag is being written, for the run log. */
const SERIES_REASON = {
  false: "the show has ended and every season is unmonitored",
  true: "it still holds a monitored season",
} as const;

/**
 * Write `plans`' season flags — and the series' own flag — to Sonarr, and
 * repair what the write flattens.
 *
 * Costs one GET per series with episodes, plus a PUT when anything actually
 * disagrees — local *arr calls, not metered provider ones. The GET is
 * unavoidable: `monitored`, `status` and `seasons[]` all live on the series
 * resource and Sonarr wants the whole resource back, so there is nothing to
 * write without reading first. It also tells us what already holds the value we
 * were going to write, which is what keeps a steady-state sweep down to that
 * single read. Both flags then go back in the *same* PUT, since they are the
 * same resource.
 *
 * The write cascades — see `SonarrClient.updateSeries` — rewriting every episode
 * of a changed season to the season's new value. `correct` is every episode the
 * sweep settled on the other value, and putting those back is the whole reason
 * this is safe to do in both directions:
 *
 *   - Turning a season **off** would clear the unaired episodes that are
 *     monitored on purpose. They go straight back.
 *   - Turning one **on** would monitor the episodes that are on streaming —
 *     undoing the sweep's entire point. They are unmonitored straight back.
 *
 * The second is the riskier way round, because between the two calls Sonarr
 * could grab something the user already streams. It is one request wide, it
 * ends the run FAILED if it does not land (the caller collects the throw), and
 * the next sweep unmonitors those episodes again — a monitored episode that is
 * on streaming is exactly what `planItem` unmonitors. The end-of-run search
 * cannot widen it either: that reads the snapshot, where those episodes are
 * still unmonitored.
 */
async function reconcileSeasons(
  client: SonarrClient,
  conn: { name: string },
  s: { id: number; arrId: number; title: string; monitored: boolean },
  plans: SeasonPlan[],
  dryRun: boolean,
  push: Push
) {
  const series = await client.getSeriesById(s.arrId);
  const seasons = series.seasons ?? [];

  // Only a season Sonarr disagrees with is worth writing — and only a real
  // change cascades, so filtering here is also what keeps `correct` honest.
  const wanted = new Map(plans.map((p) => [p.seasonNumber, p.monitored]));
  const changing = plans.filter((p) =>
    seasons.some((sea) => sea.seasonNumber === p.seasonNumber && sea.monitored !== p.monitored)
  );

  // The series flag answers to the seasons this sweep is leaving behind, not
  // the ones it found — otherwise the show it just emptied would have to wait
  // for the next run to be unmonitored, and a show whose seasons it just turned
  // back on would spend that run unable to grab any of them.
  const after = seasons.map((sea) => ({ monitored: wanted.get(sea.seasonNumber) ?? sea.monitored }));
  const wantSeries = planSeriesMonitored(series.status, after);
  const seriesChanging = wantSeries !== null && wantSeries !== series.monitored;

  if (!changing.length && !seriesChanging) return;

  for (const monitored of [false, true] as const) {
    const group = changing.filter((p) => p.monitored === monitored);
    if (!group.length) continue;
    push(
      "action",
      `[${conn.name}] ${dryRun ? "Would mark" : "Mark"} season ` +
        `${group.map((p) => `S${p.seasonNumber}`).join(", ")} of "${s.title}" ` +
        `${monitored ? "monitored" : "unmonitored"} (${SEASON_REASON[`${monitored}`]}).`
    );
  }
  if (seriesChanging) {
    push(
      "action",
      `[${conn.name}] ${dryRun ? "Would mark" : "Mark"} series "${s.title}" ` +
        `${wantSeries ? "monitored" : "unmonitored"} (${SERIES_REASON[`${wantSeries}`]}).`
    );
  }
  if (dryRun) return;

  for (const sea of seasons) {
    const want = wanted.get(sea.seasonNumber);
    if (want !== undefined) sea.monitored = want;
  }
  // One PUT carries both: `monitored` and `seasons[]` live on the same resource,
  // and sending the series flag on its own would mean writing the seasons twice.
  if (seriesChanging) series.monitored = wantSeries;
  await client.updateSeries(series);
  if (seriesChanging) {
    // Unlike the season flags, this one *is* in the snapshot, so it has to move
    // with Sonarr or the dashboard reports the show as the sweep found it.
    await prisma.mediaItem.update({ where: { id: s.id }, data: { monitored: wantSeries } });
  }

  // Repair the cascade. No snapshot write goes with this: these episodes are
  // already recorded at the value being restored, because the sweep either put
  // them there itself or left them alone. A failure therefore shows up as
  // Sonarr and the database disagreeing, which the next sync and sweep settle.
  for (const monitored of [false, true] as const) {
    const ids = changing.filter((p) => p.monitored !== monitored).flatMap((p) => p.correct);
    if (!ids.length) continue;
    push(
      "info",
      `[${conn.name}] Putting ${ids.length} episode(s) of "${s.title}" back to ` +
        `${monitored ? "monitored" : "unmonitored"} after the season change.`
    );
    for (const batch of chunk(ids, BATCH)) {
      await client.setEpisodeMonitored(batch, monitored);
    }
  }
}

/** Every search one Radarr instance could be asked to make. */
async function radarrSearches(connectionId: number, arrIds?: number[]): Promise<Search[]> {
  // `hasFile: false` for the reason planEpisodeSearch spells out: a movie that
  // is already on disk can only be searched for an upgrade, which is not what
  // this run is for. Radarr has no cheaper shape than one search per movie —
  // a movie is one query however it is asked for — so this filter is the whole
  // saving on this side.
  const movies = await prisma.mediaItem.findMany({
    where: {
      connectionId,
      type: "MOVIE",
      monitored: true,
      hasFile: false,
      skipped: false,
      ...arrIdFilter(arrIds),
    },
    orderBy: { arrId: "asc" },
    select: { arrId: true, lastSearchedAt: true, searchFirst: true },
  });
  return movies.map((m) => ({
    kind: "movie",
    arrId: m.arrId,
    itemIds: [m.arrId],
    ...searchHistory([m]),
  }));
}

/** Every search one Sonarr instance could be asked to make. */
async function sonarrSearches(connectionId: number, arrIds?: number[]): Promise<Search[]> {
  // Every episode of every in-scope series, not only the ones being searched:
  // whether a season may be searched as a season turns on the episodes left
  // *out* of the search as much as on the ones in it. Still a narrow select,
  // for the reason sweepSonarr gives — `streamingInfo` is a JSON blob per row,
  // and none of these decisions read it.
  //
  // Read afresh rather than reusing what sweepSonarr loaded: the sweep has
  // since written its own unmonitors, re-monitors and file deletions to these
  // rows, and searching from the pre-sweep picture would ask Sonarr for
  // episodes it was just told to stop wanting. In a dry-run nothing was
  // written, so what is counted here is the pre-sweep answer — the same
  // approximation every dry-run count carries.
  // `monitored: true` is the series' own flag, gating its episodes the way
  // `radarrSearches` gates a movie. Sonarr reads a monitored episode of an
  // unmonitored series as unmonitored, so searching one asks for something the
  // show is switched off for.
  //
  // Most of the time this excludes nothing, because `reconcileSeasons` has just
  // put the series flag back on for anything holding a monitored season. What
  // it covers is the case where that did not happen: a reconcile that failed
  // against an unreachable Sonarr leaves the series off, and without this the
  // run would finish by asking that same Sonarr to go and fetch its episodes.
  // The end-of-run search should not be the one step that ignores a flag every
  // other step in the sweep respects.
  const series = await prisma.mediaItem.findMany({
    where: {
      connectionId,
      type: "TV",
      monitored: true,
      skipped: false,
      ...arrIdFilter(arrIds),
    },
    orderBy: { arrId: "asc" },
    select: {
      arrId: true,
      episodes: {
        // Ordered so a season searched by id lists its episodes in the order
        // they aired; `planEpisodeSearch` puts the seasons themselves in order.
        orderBy: { episodeNumber: "asc" },
        select: {
          arrEpisodeId: true,
          seasonNumber: true,
          monitored: true,
          hasFile: true,
          airDateUtc: true,
          lastSearchedAt: true,
          searchFirst: true,
        },
      },
    },
  });
  return planEpisodeSearch(series, new Date());
}

/** What a search writes back, so the next sweep takes its turn after the others. */
const searchedNow = () => ({ lastSearchedAt: new Date(), searchFirst: false });

/**
 * Send the chosen searches to one connection.
 *
 * Each is recorded as soon as its command is accepted, so a run that fails half
 * way neither repeats the ones that went through nor loses the ones that didn't.
 * It is recorded with no limit set too: turning one on later then starts with
 * what has waited longest.
 */
async function runSearches(
  conn: { id: number; name: string; type: "SONARR" | "RADARR"; baseUrl: string; apiKey: string },
  searches: Search[],
  dryRun: boolean,
  counts: RunCounts,
  push: Push
) {
  if (!searches.length) return;
  const of = (kind: Search["kind"]) => searches.filter((s) => s.kind === kind);
  // The items covered, not the commands sent — a season search stands in for
  // all of its own, and counting commands would read as a collapse in coverage.
  const total = searches.reduce((n, s) => n + s.itemIds.length, 0);
  counts.searchedItems += total;

  // Id searches are chunked: a whole library's worth in one command is a request
  // big enough for a proxy in front of the *arr to reject.
  if (conn.type === "RADARR") {
    push("action", `[${conn.name}] Search ${total} monitored movie(s) with no file.`);
    if (dryRun) return;
    const client = new RadarrClient(conn.baseUrl, conn.apiKey);
    for (const batch of chunk(of("movie").map((s) => s.arrId), BATCH)) {
      await client.searchMovies(batch);
      await prisma.mediaItem.updateMany({
        where: { connectionId: conn.id, type: "MOVIE", arrId: { in: batch } },
        data: searchedNow(),
      });
    }
    return;
  }

  const seasons = of("season");
  const episodeIds = of("episode").flatMap((s) => s.itemIds);
  push(
    "action",
    `[${conn.name}] Search ${total} monitored episode(s) with no file: ` +
      `${seasons.length} season search(es), ${episodeIds.length} episode search(es).`
  );
  if (dryRun) return;
  const client = new SonarrClient(conn.baseUrl, conn.apiKey);
  const record = (ids: number[]) =>
    prisma.episode.updateMany({
      where: { media: { connectionId: conn.id, type: "TV" }, arrEpisodeId: { in: ids } },
      data: searchedNow(),
    });
  for (const season of seasons) {
    await client.searchSeason(season.arrId, season.seasonNumber!);
    await record(season.itemIds);
  }
  for (const batch of chunk(episodeIds, BATCH)) {
    await client.searchEpisodes(batch);
    await record(batch);
  }
}
