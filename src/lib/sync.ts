/**
 * Sync engine.
 *
 * Pulls the current state of every enabled Sonarr/Radarr connection, enriches
 * each title with streaming availability for the user's selected countries +
 * services, and writes a fresh snapshot to PostgreSQL. The dashboard reads
 * exclusively from this snapshot.
 *
 * TV always comes from Watchmode — nothing else has per-episode availability.
 * Movies come from whichever provider `Settings.movieProvider` names: TMDB by
 * default (free and unmetered, so it leaves the Watchmode credit budget to TV),
 * or Watchmode for an install that would rather configure one provider than
 * two. See `MovieLookup`, chosen once in `runSync`.
 */

import type { MediaType, Prisma } from "@/generated/prisma/client";
import { createHash } from "node:crypto";
import { prisma, getSettings } from "./db";
import {
  ArrError,
  SonarrClient,
  RadarrClient,
  posterFromImages,
  resolveSkipTagIds,
  hasSkipTag,
  SKIP_TAG_LABEL,
  type RadarrMovie,
  type SonarrEpisode,
  type ArrTag,
} from "./arr";
import { WatchmodeClient, matchSources, type WatchmodeTitleSource } from "./watchmode";
import { lookupWatchmodeId, refreshTitleMap } from "./titlemap";
import { sanitizeExternalUrl } from "./urls";
import { mapWithConcurrency, syncConcurrency } from "./concurrency";
import { RunAbortedError, type CheckAbort } from "./jobs";
import { nextAnswerHistory } from "./sweepLimits";
import {
  TmdbClient,
  matchTmdbProviders,
  isTmdbNotFound,
  type MatchedTmdbProvider,
} from "./tmdb";
import {
  clampWatchmodeCacheDays,
  describeWatchmodeCache,
  watchmodeCacheDisabled,
  watchmodeCacheTtlMs,
} from "./watchmodeCache";

export interface SyncResult {
  connections: number;
  movies: number;
  series: number;
  onStreamingMovies: number;
  onStreamingSeries: number;
  // How many series actually hit the Watchmode episodes endpoint this sync,
  // and how many were skipped as unchanged/fresh (credit-saving visibility).
  tvProviderCalls: number;
  tvSkipped: number;
  /**
   * Of `tvProviderCalls`, series looked up only because a newly aired episode
   * was still unconfirmed (`Settings.recheckNewEpisodes`) — the credits that
   * setting costs, so the run log can say so.
   */
  tvNewEpisodeRechecks: number;
  /** Episodes assumed on streaming ahead of Watchmode (`assumeNewEpisodesStream`). */
  tvAssumedEpisodes: number;
  /** Movies that hit their availability provider, and those served from cache. */
  movieProviderCalls: number;
  movieSkipped: number;
  /** Series that hit the title-level sources endpoint for provider deep links. */
  tvLinkCalls: number;
  /** On-streaming series with ≥1 provider Watchmode gave no `web_url` for. */
  tvMissingLinks: number;
  /** Titles left alone because they carry the ss-skip tag. */
  taggedSkipped: number;
  /** Movies whose TMDB id no longer resolves (candidates for removal). */
  tmdbMissingMovies: number;
  /**
   * Connections whose library could not be read. Their rows are whatever the
   * last good sync left, so nothing may be decided from them this time round.
   * Reported here and not repeated in `errors`.
   */
  failedConnections: { id: number; name: string; error: string }[];
  /**
   * Titles a scoped sync was asked for and could not fetch — the same problem,
   * one title wide.
   */
  unrefreshedTitles: { connectionId: number; arrId: number }[];
  errors: string[];
}

// Optional progress sink so a sync can stream status into a run log.
export type ProgressFn = (level: "info" | "action" | "warn", msg: string) => void;
const noopProgress: ProgressFn = () => {};

/** A sync driven outside a run has nothing that could ask it to stop. */
const noopCheckAbort: CheckAbort = async () => {};

/** One title a scoped sync should refresh, instead of the whole library. */
export interface SyncTarget {
  connectionId: number;
  type: MediaType;
  arrId: number;
}

export interface SyncOptions {
  /**
   * Refresh only these titles. Connections none of them belong to are skipped
   * entirely, and the "anything untouched has left the instance" prune is
   * skipped too — this pass never saw the rest of the library, so every other
   * row is untouched by definition rather than gone.
   */
  targets?: SyncTarget[];
  /**
   * Ignore the freshness windows and pull provider data for the targets even if
   * their cached answer is still young. A webhook-triggered sweep asks about a
   * title *because* something just changed for it, so a cached answer is the
   * wrong one to act on.
   */
  force?: boolean;
  /**
   * Called between titles and between connections; throws if an admin has asked
   * the run to stop. Optional because a sync can be driven outside a run (tests,
   * a direct call), where there is nothing to stop.
   *
   * A sync that stops part-way must never prune, and does not: the throw leaves
   * `syncRadarr`/`syncSonarr` before the "anything untouched has left the
   * instance" delete, which would otherwise read every title the pass had not
   * reached yet as gone from Sonarr/Radarr.
   */
  checkAbort?: CheckAbort;
}

/** The newly-aired episode behaviours, as `syncSonarr` receives them. */
interface NewEpisodeOptions {
  /** `Settings.recheckNewEpisodes` — see `newEpisodeRecheckDue`. */
  recheck: boolean;
  /**
   * `Settings.assumeNewEpisodesStream` — see `newEpisodesAwaitingStreaming` and
   * `seasonEpisodesAssumedStreaming`.
   */
  assume: boolean;
  /** How long an episode counts as new — see `newEpisodeWindowMs`. */
  windowMs: number;
}

/** How much of one connection a sync pass should cover. */
interface SyncScope {
  /** Undefined = the whole library; otherwise just these *arr ids. */
  arrIds?: number[];
  force: boolean;
}

const FULL_SCOPE: SyncScope = { force: false };

/**
 * Everything `syncRadarr` needs to answer "is this movie on streaming?".
 *
 * A discriminated union rather than two optional clients: the choice is made
 * once, in `runSync`, where the settings are, and each branch below carries
 * exactly the configuration its provider reads — Watchmode's countries and
 * source ids are a different axis from TMDB's regions and provider ids, and
 * mixing them is the bug this shape prevents.
 */
type MovieLookup =
  | {
      kind: "tmdb";
      tmdb: TmdbClient;
      regions: string[];
      providerIds: number[];
      countedTypes: string[];
    }
  | {
      kind: "watchmode";
      wm: WatchmodeClient;
      regions: string[];
      serviceIds: number[];
      countedTypes: string[];
      /** Source id -> logo, so movie tiles render the same as series ones. */
      logos: Map<number, string | null>;
      /**
       * The configured Watchmode cache window (`Settings.watchmodeCacheDays`),
       * carried on the lookup because it is a property of the *provider* being
       * asked, not of the media type — the TMDB branch has no equivalent.
       */
      ttlMs: number;
    };

/**
 * Fingerprint of the settings an availability answer was matched against.
 *
 * What is stored is "on *your* services", not everything the provider said, so
 * a cached answer is only good while the selection behind it is unchanged.
 * Kept per row rather than cleared when the settings are saved: ticking a
 * service and unticking it again then costs nothing, and a sync stopped half way
 * knows which titles it had already redone.
 */
export function availabilityKey(
  provider: "tmdb" | "watchmode",
  regions: string[],
  services: number[],
  types: string[]
): string {
  const parts = [
    provider,
    [...regions].sort(),
    [...services].sort((a, b) => a - b),
    [...types].sort(),
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** Whether a stored answer was matched against different settings from `key`. */
function matchedElsewhere(stored: string | null | undefined, key: string): boolean {
  return !!stored && stored !== key;
}

/** How long a successful movie lookup stays good, per provider. */
function movieTtlMs(lookup: MovieLookup): number {
  return lookup.kind === "watchmode" ? lookup.ttlMs : MOVIE_TTL_MS;
}

// A series whose Watchmode data is younger than the configured window is not
// re-pulled unless the changes feed says it changed. On a paid plan that is a
// safety net for a feed that is unavailable or misses something; on a free one
// it is the only rationing there is, which is why the window is a setting —
// see lib/watchmodeCache.ts.

// Movies have no changes feed to consult, so their freshness is purely
// time-based. TMDB's window is fixed and short because its calls are free: a
// day-old answer is a good one, and availability moves monthly.
const MOVIE_TTL_HOURS = 24;
export const MOVIE_TTL_MS = MOVIE_TTL_HOURS * 60 * 60 * 1000;

// A movie answered by Watchmode instead of TMDB uses the *Watchmode* window
// above, not this one: what makes a 24-hour re-check affordable is that TMDB
// calls are free, whereas every Watchmode lookup spends a credit.

// Re-probe the Watchmode plan at most this often (in case the user upgrades
// from free to paid, or vice versa).
const PLAN_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

/** Prisma's Json input type needs an index signature; our shapes are plain
 *  JSON-safe objects, so cast at the boundary rather than polluting the types. */
const asJson = (v: unknown) => v as Prisma.InputJsonValue;

/**
 * Sonarr's `airDateUtc` as a Date, or null when there isn't a usable one.
 *
 * Guarding the parse matters because the value lands in a `TIMESTAMP` column:
 * `new Date("")` and `new Date("TBA")` both yield an Invalid Date, which Prisma
 * rejects at write time — and the write is a `createMany` for the whole series,
 * so one unparseable date would cost the entire episode snapshot.
 */
export function parseAirDate(raw: string | undefined): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The newly-aired window used when the Watchmode cache is switched off.
 *
 * Seven days covers Watchmode's usual lag of a few days while making sure an
 * episode that is never coming to the user's services stops costing credits,
 * and stops being assumed, within a week. It is also the cache window's own
 * default, so on a default install the two are the same either way.
 */
export const DEFAULT_NEW_EPISODE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long after airing an episode counts as "new" for the newly-aired rules
 * below: the configured Watchmode cache window.
 *
 * The cache window is the question these rules answer. It is how long a
 * Watchmode answer is believed, so it is also how long a new episode can sit
 * behind a stale "not on streaming" — and therefore how long it is worth
 * re-checking or assuming before treating Watchmode's silence as an answer.
 * Lengthening the window to save credits lengthens this with it, which costs
 * more re-checks per episode but is the same trade the user made for the rest
 * of the library.
 *
 * Caching switched off (a zero window) falls back to
 * `DEFAULT_NEW_EPISODE_WINDOW_MS` rather than switching both rules off: with
 * no cache nothing needs re-checking early, but Watchmode's lag is still
 * there, and a zero-length window would make the assumption impossible.
 */
export function newEpisodeWindowMs(cacheTtlMs: number): number {
  return cacheTtlMs > 0 ? cacheTtlMs : DEFAULT_NEW_EPISODE_WINDOW_MS;
}

/**
 * How often a series with an unconfirmed new episode is looked up again.
 * Daily: Watchmode's own lag is measured in days, so asking more often would
 * mostly buy the same "not yet" answer for a credit each time.
 */
export const NEW_EPISODE_RECHECK_MS = 24 * 60 * 60 * 1000;

/** The fields of an episode the newly-aired rules read, from Sonarr or the snapshot. */
export interface NewEpisodeCandidate {
  seasonNumber: number;
  episodeNumber: number;
  airDateUtc: Date | null;
}

/** A newly aired episode still waiting for Watchmode to list it. */
export interface AwaitingEpisode {
  /** `${season}x${episode}`, the key the sync's maps use. */
  key: string;
  airDateUtc: Date;
  /** The episode before it, which Watchmode has confirmed on the user's services. */
  previousKey: string;
}

/**
 * Newly aired episodes of a show that is otherwise caught up on the user's
 * services, and that Watchmode has not yet confirmed there.
 *
 * Watchmode typically lists an episode's streaming sources a few days after it
 * airs. Until then it either omits the episode or returns it with no matching
 * sources, so the sweep reads it as "not on streaming" — and once the series is
 * cached, the cache window (7 days by default) keeps that answer long after
 * Watchmode has caught up. A show the user streams week to week therefore ran
 * a week or more behind. This is what both remedies key off:
 * `Settings.recheckNewEpisodes` re-asks for these series sooner, and
 * `Settings.assumeNewEpisodesStream` lets the episode borrow its predecessor's
 * services in the meantime.
 *
 * An episode qualifies when it:
 *   - aired within `windowMs` (see `newEpisodeWindowMs`) — not in the future,
 *     not long gone;
 *   - is not in `confirmed`, the episodes Watchmode itself put on the user's
 *     services (an assumption from an earlier pass does not count); and
 *   - directly follows, in season/episode order, an episode that *is* in
 *     `confirmed`.
 *
 * The last condition is what keeps this cheap and honest. It is the signal
 * that the show is released on the user's service as it airs; without it,
 * every new episode of a show the user does not stream at all — or one whose
 * service runs a season behind — would earn daily lookups and a false "on
 * streaming". A season premiere qualifies through the previous season's
 * finale, so a returning show is covered from its first episode. Requiring a
 * *confirmed* predecessor also means one assumption cannot vouch for the next.
 *
 * Specials (season 0) are ignored, as everywhere else in sync.
 */
export function newEpisodesAwaitingStreaming(
  episodes: NewEpisodeCandidate[],
  confirmed: Set<string>,
  now: number,
  windowMs: number
): AwaitingEpisode[] {
  const ordered = episodes
    .filter((e) => e.seasonNumber > 0)
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  const out: AwaitingEpisode[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const ep = ordered[i];
    const air = ep.airDateUtc;
    if (!air) continue;
    const age = now - air.getTime();
    if (age < 0 || age > windowMs) continue;
    const key = `${ep.seasonNumber}x${ep.episodeNumber}`;
    if (confirmed.has(key)) continue;
    const prev = ordered[i - 1];
    const previousKey = `${prev.seasonNumber}x${prev.episodeNumber}`;
    if (!confirmed.has(previousKey)) continue;
    out.push({ key, airDateUtc: air, previousKey });
  }
  return out;
}

/** An episode a season-wide assumption covers, and where its services come from. */
export interface SeasonAssumedEpisode {
  /** `${season}x${episode}`, the key the sync's maps use. */
  key: string;
  /** The latest of the season's settled episodes, all confirmed by Watchmode. */
  sourceKey: string;
}

/**
 * Episodes assumed on streaming because the rest of their season already is
 * (`Settings.assumeNewEpisodesStream`, alongside `newEpisodesAwaitingStreaming`).
 *
 * The episode-by-episode rule only reaches one episode past the last confirmed
 * one, so a season whose service drops two at once, or one Watchmode falls more
 * than an episode behind on, still had episodes read as "not on streaming". This
 * rule looks at the season instead: if its **settled** episodes — those that
 * aired before `now − windowMs`, long enough ago for Watchmode to have caught
 * up — are *all* confirmed on the user's services, the season is being released
 * there, and every other episode of it is assumed to follow.
 *
 * "Every other" includes episodes that have not aired yet, and ones with no
 * announced date. That is the point: they are unmonitored ahead of time, so
 * Sonarr never grabs what the user's service is about to carry. The cost of
 * being wrong is bounded the same way as everywhere else here. Once an
 * assumed episode has itself been out longer than the window, it counts as
 * settled; if Watchmode still has not confirmed it, the season no longer
 * qualifies, and the assumption lifts from **all** of its remaining episodes at
 * once — the show has stopped arriving on the service, and the next sweep
 * re-monitors what it had unmonitored.
 *
 * A season with no settled episodes (a premiere still inside the window) gives
 * nothing to go on and is left to the episode-by-episode rule, which reaches a
 * premiere through the previous season's finale. Each season is judged on its
 * own: an earlier season being on streaming says nothing about this one, since
 * services often carry back seasons long before current ones. Specials
 * (season 0) are ignored, as everywhere else in sync.
 *
 * Episodes already in `confirmed` are not returned — they need no assumption.
 * Each assumed episode borrows the services of the season's latest settled
 * episode, the closest evidence of where the season is being released now.
 */
export function seasonEpisodesAssumedStreaming(
  episodes: NewEpisodeCandidate[],
  confirmed: Set<string>,
  now: number,
  windowMs: number
): SeasonAssumedEpisode[] {
  const settledBefore = now - windowMs;
  const bySeason = new Map<number, NewEpisodeCandidate[]>();
  for (const e of episodes) {
    if (e.seasonNumber <= 0) continue;
    const list = bySeason.get(e.seasonNumber);
    if (list) list.push(e);
    else bySeason.set(e.seasonNumber, [e]);
  }
  const keyOf = (e: NewEpisodeCandidate) => `${e.seasonNumber}x${e.episodeNumber}`;
  const out: SeasonAssumedEpisode[] = [];
  for (const [, eps] of [...bySeason.entries()].sort(([a], [b]) => a - b)) {
    eps.sort((a, b) => a.episodeNumber - b.episodeNumber);
    const isSettled = (e: NewEpisodeCandidate) =>
      e.airDateUtc !== null && e.airDateUtc.getTime() < settledBefore;
    const settled = eps.filter(isSettled);
    if (!settled.length || !settled.every((e) => confirmed.has(keyOf(e)))) continue;
    const sourceKey = keyOf(settled[settled.length - 1]);
    for (const e of eps) {
      if (isSettled(e) || confirmed.has(keyOf(e))) continue;
      out.push({ key: keyOf(e), sourceKey });
    }
  }
  return out;
}

/**
 * Whether a series the cache window would otherwise skip should be looked up
 * again because of a newly aired episode (`Settings.recheckNewEpisodes`).
 *
 * Due when an awaiting episode (see `newEpisodesAwaitingStreaming`) either
 * aired after the last lookup — nothing has been asked about it at all — or
 * has been waiting at least `NEW_EPISODE_RECHECK_MS` since that lookup.
 *
 * What bounds the credits: one lookup per series per day at most, only for
 * series with an episode inside the newly-aired window whose predecessor is
 * confirmed on the user's services, and it stops the moment Watchmode confirms
 * the episode. So on the default 7-day window a weekly show costs at most
 * about eight lookups per episode in the worst case (one on airing, then
 * daily), and usually two or three.
 *
 * Deliberately fed only by `newEpisodesAwaitingStreaming`, not by
 * `seasonEpisodesAssumedStreaming`: the season rule covers unaired episodes
 * that no lookup could confirm yet, and widening the recheck to it would spend
 * credits on exactly those.
 */
export function newEpisodeRecheckDue(
  awaiting: AwaitingEpisode[],
  providerSyncedAt: Date,
  now: number
): boolean {
  const lastPull = providerSyncedAt.getTime();
  return awaiting.some(
    (a) => lastPull <= a.airDateUtc.getTime() || now - lastPull >= NEW_EPISODE_RECHECK_MS
  );
}

export interface StreamingInfoEntry {
  sourceId: number;
  name: string;
  type: string;
  region: string;
  logo?: string | null;
  webUrl?: string | null;
}

function streamingInfoJson(
  matched: WatchmodeTitleSource[],
  logos?: Map<number, string | null>
): StreamingInfoEntry[] {
  return matched.map((s) => ({
    sourceId: s.source_id,
    name: s.name,
    type: s.type,
    region: s.region,
    logo: logos?.get(s.source_id) ?? null,
    // Watchmode returns a placeholder sentence here on free plans, so only keep
    // real absolute URLs.
    webUrl: sanitizeExternalUrl(s.web_url),
  }));
}

/**
 * Collapse the per-episode matches of a series into one provider list for the
 * show tile: one entry per streaming service, keeping the first deep link we
 * saw and filling in the service logo from the Watchmode sources catalogue.
 */
function aggregateSeriesProviders(
  perEpisode: Iterable<StreamingInfoEntry[]>,
  logos: Map<number, string | null>
): StreamingInfoEntry[] {
  const bySource = new Map<number, StreamingInfoEntry>();
  for (const entries of perEpisode) {
    for (const e of entries) {
      const existing = bySource.get(e.sourceId);
      if (!existing) {
        bySource.set(e.sourceId, {
          ...e,
          // Always take the logo from the catalogue so shows whose episode data
          // came from cache (before logos were stored) still render one.
          logo: logos.get(e.sourceId) ?? e.logo ?? null,
        });
      } else if (!existing.webUrl && e.webUrl) {
        existing.webUrl = e.webUrl;
      }
    }
  }
  return [...bySource.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Streaming service id -> browser deep link, from a set of title sources.
 *
 * Only `web_url` is considered: Watchmode also returns `ios_url`/`android_url`,
 * but those are app-scheme links that are useless in a browser.
 */
export function providerLinkMap(
  sources: Pick<WatchmodeTitleSource, "source_id" | "web_url">[]
): Map<number, string> {
  const links = new Map<number, string>();
  for (const s of sources) {
    if (links.has(s.source_id)) continue; // first region wins
    const url = sanitizeExternalUrl(s.web_url);
    if (url) links.set(s.source_id, url);
  }
  return links;
}

/** Deep links already persisted on a series' provider list (free to reuse). */
function storedProviderLinks(info: unknown): Map<number, string> {
  if (!Array.isArray(info)) return new Map();
  return providerLinkMap(
    (info as StreamingInfoEntry[])
      .filter((e) => e && typeof e.sourceId === "number")
      .map((e) => ({ source_id: e.sourceId, web_url: e.webUrl ?? undefined }))
  );
}

/**
 * Whether it is time to (re)ask Watchmode for a series' provider deep links.
 *
 * Intentionally independent of the episode-availability TTL — a show whose
 * episodes are still fresh would otherwise keep its unlinked logos for the
 * whole window — but still rate-limited to one request per window so a source
 * Watchmode has no link for can't be re-probed on every sync.
 */
export function providerLinksAreStale(
  lastCheckedAt: Date | null | undefined,
  now: number,
  ttlMs: number
): boolean {
  if (!lastCheckedAt) return true; // never asked (incl. rows predating the column)
  return now - lastCheckedAt.getTime() >= ttlMs;
}

/** Fill in any missing deep links from `links`. Returns true if all are set. */
export function applyProviderLinks(
  entries: StreamingInfoEntry[],
  links: Map<number, string>
): boolean {
  let complete = true;
  for (const e of entries) {
    if (!e.webUrl) e.webUrl = links.get(e.sourceId) ?? null;
    if (!e.webUrl) complete = false;
  }
  return complete;
}

export async function runSync(
  progress: ProgressFn = noopProgress,
  options: SyncOptions = {}
): Promise<SyncResult> {
  const settings = await getSettings();
  const errors: string[] = [];
  const result: SyncResult = {
    connections: 0,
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
    failedConnections: [],
    unrefreshedTitles: [],
    errors,
  };

  const checkAbort: CheckAbort = options.checkAbort ?? noopCheckAbort;

  // A scoped sync narrows the work twice over: to the connections the targets
  // live on, and within each of those to the target ids.
  const scopes = options.targets ? scopeByConnection(options.targets, !!options.force) : null;
  const connections = settings.connections.filter(
    (c) => c.enabled && (!scopes || scopes.has(c.id))
  );
  result.connections = connections.length;

  const hasRadarr = connections.some((c) => c.type === "RADARR");
  const hasSonarr = connections.some((c) => c.type === "SONARR");
  // How long a Watchmode answer stays good, as configured on the Watchmode
  // settings card. Clamped on the way in so a hand-edited row can't disable
  // caching (or the freshness check) outright.
  const wmCacheDays = clampWatchmodeCacheDays(settings.watchmodeCacheDays);
  const wmTtlMs = watchmodeCacheTtlMs(wmCacheDays);
  const wmCacheLabel = describeWatchmodeCache(wmCacheDays);
  // Zero days: nothing is ever fresh. The freshness checks need no special case
  // — a zero window fails every `age < ttl` test on its own — but the run log
  // and the changes feed do, because with nothing skippable the feed's answer
  // has nowhere to be used.
  const wmCacheOff = watchmodeCacheDisabled(wmCacheDays);
  // TV is Watchmode by necessity; movies follow the configured provider.
  const watchmodeMovies = settings.movieProvider === "WATCHMODE";
  // One client and one key ring serve both media types, so Watchmode is set up
  // when *either* half of the library needs it.
  const needsWatchmode = hasSonarr || (hasRadarr && watchmodeMovies);

  // Validate only what's needed for the connection types actually configured,
  // and say which half of the library the missing setting is holding up — with
  // a movie provider to choose from, "needed for TV" is no longer implied.
  if (needsWatchmode) {
    const forWhat = hasSonarr ? (hasRadarr && watchmodeMovies ? "TV and movies" : "TV") : "movies";
    if (!settings.watchmodeApiKeys.length)
      throw new Error(`Watchmode API key is not configured (needed for ${forWhat}).`);
    if (!settings.countries.length)
      throw new Error(`No Watchmode countries selected (needed for ${forWhat}).`);
    if (!settings.serviceIds.length)
      throw new Error(`No Watchmode streaming services selected (needed for ${forWhat}).`);
  }
  if (hasRadarr && !watchmodeMovies) {
    if (!settings.tmdbApiKey) throw new Error("TMDB API key is not configured (needed for movies).");
    if (!settings.tmdbRegions.length) throw new Error("No TMDB regions selected (needed for movies).");
    if (!settings.tmdbProviderIds.length) throw new Error("No TMDB movie providers selected (needed for movies).");
  }

  // TV (Watchmode) setup — only when a Sonarr connection exists.
  let wm: WatchmodeClient | null = null;
  // Set of Watchmode ids whose episodes changed since the last sync. When
  // present, series NOT in this set (and still within the freshness TTL) skip
  // the per-series Watchmode call entirely — the main credit saving.
  let changedIds: Set<number> | null = null;
  // Detected Watchmode plan for this run (drives whether the Changes API is used).
  let watchmodePlan: "paid" | "free" | "unknown" | null = null;
  // Timestamp captured *before* work starts; becomes the next changes cursor.
  const syncStartedAt = new Date();

  if (needsWatchmode && settings.watchmodeApiKeys.length) {
    // Ensure the local Title ID map is fresh (self-throttles to a 12h window).
    // A failure here is non-fatal: findTitleId falls back to the search API.
    try {
      await refreshTitleMap();
    } catch (e) {
      errors.push(`Title ID map refresh failed (using search fallback): ${(e as Error).message}`);
    }
    // The whole key ring, so a run that exhausts one key carries on with the
    // next instead of failing halfway through the library.
    wm = new WatchmodeClient(settings.watchmodeApiKeys, {
      onKeyExhausted: ({ number, total, error }) => {
        // Read after the key was retired, so this is the key that takes over.
        const next = wm?.activeKeyNumber;
        progress(
          "info",
          `Watchmode API key ${number}/${total} is spent (${error.message})` +
            (next ? ` — switching to key ${next}.` : " — no keys left.")
        );
      },
      // Only the escalations are logged. Every request held up by a burst
      // reports it, so logging each one would bury the run log in lines that
      // all describe the same moment; the pacing changing is the part that
      // says something new about the run.
      onRateLimited: ({ intervalMs, escalated }) => {
        if (!escalated) return;
        progress(
          "info",
          `Watchmode is rate limiting requests — pacing them ${intervalMs}ms apart for the rest of this sync.`
        );
      },
    });
    if (wm.keyCount > 1) {
      progress("info", `Using ${wm.keyCount} Watchmode API keys, starting with key 1.`);
    }

    // Detect the account plan (cached). Only paid plans can use the premium
    // Changes API; free plans fall back on the cache window alone. Re-probe if
    // we've never checked or the last check is stale (user may have upgraded).
    //
    // Only worth a request when there is a changes feed to consult, i.e. when
    // there is a Sonarr connection: the feed is episode-shaped, so an install
    // using Watchmode for movies alone would spend a credit on an answer it can
    // never act on.
    watchmodePlan = settings.watchmodePlan as "paid" | "free" | "unknown" | null;
    const planStale =
      !settings.watchmodePlanCheckedAt ||
      Date.now() - settings.watchmodePlanCheckedAt.getTime() > PLAN_RECHECK_MS;
    if (hasSonarr && (!watchmodePlan || watchmodePlan === "unknown" || planStale)) {
      const detected = await wm.detectPlan();
      // Keep a previous definitive result if the probe was inconclusive.
      watchmodePlan = detected === "unknown" ? watchmodePlan ?? "unknown" : detected;
      await prisma.settings.update({
        where: { id: 1 },
        data: { watchmodePlan, watchmodePlanCheckedAt: new Date() },
      });
      progress("info", `Watchmode plan detected: ${watchmodePlan}.`);
    }

    if (scopes) {
      // A scoped sync names the series it cares about and pulls them regardless
      // (see SyncOptions.force), so the feed has nothing to decide and its
      // paginated calls would be spent for nothing.
      changedIds = null;
    } else if (!hasSonarr) {
      // No series to ask about — see the plan probe above. Movies fall back to
      // their freshness window exactly as they do on TMDB.
      changedIds = null;
    } else if (wmCacheOff) {
      // With caching off nothing can be skipped, so knowing what changed buys
      // nothing and the feed's paginated calls would be spent for an answer
      // with nowhere to go.
      changedIds = null;
      progress(
        "info",
        "Watchmode caching is disabled — every series is looked up again this sync."
      );
    } else if (watchmodePlan === "paid") {
      // Ask Watchmode which titles changed since our last sync. A few paginated
      // calls cover the whole feed regardless of library size.
      if (settings.watchmodeChangesCursor) {
        try {
          changedIds = await wm.episodesChangedSince(settings.watchmodeChangesCursor);
          progress("info", `Watchmode changes feed: ${changedIds.size} title(s) changed since last sync.`);
        } catch (e) {
          changedIds = null;
          progress(
            "info",
            `Watchmode changes feed error (${(e as Error).message}); using the ${wmCacheLabel} refresh fallback this run.`
          );
        }
      } else {
        progress("info", "First Watchmode sync — pulling all series (building cache).");
      }
    } else {
      // Free/unknown plan: no premium Changes API. Rely on the TTL only.
      changedIds = null;
      progress(
        "info",
        `Watchmode plan is "${watchmodePlan}" — Changes API unavailable; relying on the ${wmCacheLabel} refresh cache.`
      );
    }
  }
  const regions = settings.countries;
  const serviceIds = settings.serviceIds;
  const countedTypes = settings.countedTypes;

  // Service id -> logo URL, used to show provider logos on the dashboard.
  // One cheap call per sync (in-process cached for 6h) and non-fatal on failure.
  const wmLogos = new Map<number, string | null>();
  if (wm) {
    try {
      for (const src of await wm.sources(regions)) {
        if (!wmLogos.has(src.id)) wmLogos.set(src.id, src.logo_100px ?? null);
      }
    } catch (e) {
      errors.push(`Could not load Watchmode service logos: ${(e as Error).message}`);
    }
  }

  // Movie setup — only when a Radarr connection exists, and only for the
  // provider that will actually be asked. The unused provider's configuration
  // is left alone rather than cleared, so switching back needs no re-entry.
  const tmdb =
    hasRadarr && !watchmodeMovies && settings.tmdbApiKey
      ? new TmdbClient(settings.tmdbApiKey, {
          // As for Watchmode: only the escalations, since every request caught
          // by one burst reports it and they all describe the same moment.
          onRateLimited: ({ intervalMs, escalated }) => {
            if (!escalated) return;
            progress(
              "info",
              `TMDB is rate limiting requests — pacing them ${intervalMs}ms apart for the rest of this sync.`
            );
          },
        })
      : null;
  const movieLookup: MovieLookup | null = !hasRadarr
    ? null
    : watchmodeMovies
    ? wm
      ? {
          kind: "watchmode",
          wm,
          regions,
          serviceIds,
          countedTypes,
          logos: wmLogos,
          ttlMs: wmTtlMs,
        }
      : null
    : tmdb
    ? {
        kind: "tmdb",
        tmdb,
        regions: settings.tmdbRegions,
        providerIds: settings.tmdbProviderIds,
        countedTypes: settings.tmdbCountedTypes,
      }
    : null;

  for (const conn of connections) {
    await checkAbort();
    const scope = scopes?.get(conn.id) ?? FULL_SCOPE;
    try {
      progress(
        "info",
        `Syncing ${conn.type === "RADARR" ? "movies" : "series"} from "${conn.name}"` +
          (scope.arrIds ? ` (${scope.arrIds.length} title(s))` : "") +
          "…"
      );
      if (conn.type === "RADARR") {
        if (!movieLookup)
          throw new Error(
            `${watchmodeMovies ? "Watchmode" : "TMDB"} is not configured (needed for movies).`
          );
        await syncRadarr(conn, movieLookup, result, errors, progress, checkAbort, scope);
      } else {
        if (!wm) throw new Error("Watchmode is not configured.");
        await syncSonarr(
          conn,
          wm,
          regions,
          serviceIds,
          countedTypes,
          result,
          errors,
          changedIds,
          wmLogos,
          wmTtlMs,
          {
            recheck: settings.recheckNewEpisodes,
            assume: settings.assumeNewEpisodesStream,
            windowMs: newEpisodeWindowMs(wmTtlMs),
          },
          checkAbort,
          scope
        );
      }
    } catch (e) {
      // One unreachable instance is a recorded error and the next connection is
      // still worth syncing — but an abort is the run being told to stop, so it
      // has to escape this catch rather than be filed as a connection failure.
      if (e instanceof RunAbortedError) throw e;
      result.failedConnections.push({
        id: conn.id,
        name: conn.name,
        error: (e as Error).message,
      });
    }
  }

  // Advance the changes cursor only on a paid plan (the only case the cursor is
  // consumed). Using the pre-work timestamp guarantees we never miss a change
  // that landed while this sync was running.
  //
  // A scoped sync must never advance it: it looked at a handful of series, so
  // moving the cursor would mark every *other* change in the feed as seen.
  //
  // Nor may a pass that could not read one of the instances: its series never
  // saw the changes this feed just listed, and would wait out the whole cache
  // window for them.
  if (
    hasSonarr &&
    wm &&
    watchmodePlan === "paid" &&
    !scopes &&
    !result.failedConnections.length
  ) {
    await prisma.settings.update({
      where: { id: 1 },
      data: { watchmodeChangesCursor: syncStartedAt },
    });
  }

  const movieWindow = watchmodeMovies
    ? wmCacheOff
      ? "no"
      : wmCacheLabel
    : `${MOVIE_TTL_HOURS}h`;
  progress(
    "info",
    `Watchmode calls this sync: ${result.tvProviderCalls} episode fetch(es) across ${result.series} series ` +
      `(${result.tvSkipped} skipped as unchanged/fresh), ` +
      `${result.tvLinkCalls} provider-link fetch(es). ` +
      `${watchmodeMovies ? "Watchmode (movies)" : "TMDB"} calls: ${result.movieProviderCalls} ` +
      `across ${result.movies} movies ` +
      `(${result.movieSkipped} served from cache, ${movieWindow} freshness window). ` +
      `${result.taggedSkipped} title(s) ignored via the "${SKIP_TAG_LABEL}" tag.`
  );
  if (result.tvNewEpisodeRechecks) {
    progress(
      "info",
      `${result.tvNewEpisodeRechecks} of those episode fetch(es) were early re-checks for a newly ` +
        `aired episode Watchmode had not listed yet.`
    );
  }
  if (result.tvAssumedEpisodes) {
    progress(
      "info",
      `${result.tvAssumedEpisodes} newly aired episode(s) assumed on the same services as the ` +
        `episode before them until Watchmode lists them.`
    );
  }
  if (result.tvMissingLinks) {
    progress(
      "warn",
      `${result.tvMissingLinks} series have a streaming service Watchmode gives no web_url for — ` +
        `those provider logos fall back to a search on the service itself.`
    );
  }

  return result;
}

async function syncRadarr(
  conn: { id: number; name: string; baseUrl: string; apiKey: string },
  lookup: MovieLookup,
  result: SyncResult,
  errors: string[],
  progress: ProgressFn,
  checkAbort: CheckAbort,
  scope: SyncScope = FULL_SCOPE
) {
  const client = new RadarrClient(conn.baseUrl, conn.apiKey);
  const movies = scope.arrIds
    ? await fetchScoped(scope.arrIds, (id) => client.getMovie(id), conn, "movie", result)
    : await client.getMovies();
  const skipIds = await readSkipTagIds(client);
  const answerKey = availabilityKey(
    lookup.kind,
    lookup.regions,
    lookup.kind === "tmdb" ? lookup.providerIds : lookup.serviceIds,
    lookup.countedTypes
  );

  // One read of the existing snapshot instead of a lookup per title. Used for
  // the freshness check and to carry cached availability forward on a skip.
  const existingRows = await prisma.mediaItem.findMany({
    where: { connectionId: conn.id, type: "MOVIE", ...arrIdFilter(scope) },
    select: {
      arrId: true,
      // Only the Watchmode path reads this, but selecting it unconditionally
      // costs one integer per row and keeps the two branches symmetrical.
      watchmodeId: true,
      providerSyncedAt: true,
      streamingUnknown: true,
      onStreaming: true,
      streamingInfo: true,
      tmdbMissing: true,
      skipped: true,
      availabilityKey: true,
      lastAnswer: true,
      answerChangedAt: true,
    },
  });
  const existingByArrId = new Map(existingRows.map((r) => [r.arrId, r]));

  // Every row touched by this pass gets exactly this timestamp, so anything
  // still older afterwards is a title that has left Radarr. Comparing against a
  // single app-side instant avoids both the "send every id we saw" query and
  // any dependence on the database clock agreeing with ours.
  const syncedAt = new Date();
  const now = syncedAt.getTime();

  await mapWithConcurrency(movies, syncConcurrency(), async (movie) => {
    // Per title, before any work on it: the throw leaves `mapWithConcurrency`
    // and, crucially, skips the prune below — a pass that stopped early has no
    // standing to say the titles it never reached are gone from Radarr.
    await checkAbort();
    const base = {
      title: movie.title,
      year: movie.year ?? null,
      posterUrl: posterFromImages(movie.images),
      tmdbId: movie.tmdbId ?? null,
      imdbId: movie.imdbId ?? null,
      monitored: movie.monitored,
      hasFile: movie.hasFile,
      movieFileId: movie.movieFile?.id ?? null,
      sizeOnDisk: movie.movieFile?.size ?? null,
      lastSyncedAt: syncedAt,
    };
    const key = {
      connectionId_type_arrId: { connectionId: conn.id, type: "MOVIE" as const, arrId: movie.id },
    };

    if (hasSkipTag(movie.tags, skipIds)) {
      // Don't spend an API call and don't record availability: the sweep must
      // never act on this title. We still refresh the basic metadata so it
      // shows up correctly elsewhere.
      result.taggedSkipped++;
      result.movies++;
      const skippedState = {
        skipped: true,
        onStreaming: false,
        streamingUnknown: true,
        streamingInfo: [],
        lastAnswer: null,
        answerChangedAt: null,
      };
      await prisma.mediaItem.upsert({
        where: key,
        create: { connectionId: conn.id, type: "MOVIE", arrId: movie.id, ...base, ...skippedState },
        update: { ...base, ...skippedState },
      });
      return;
    }

    const existing = existingByArrId.get(movie.id);

    // Movies have no equivalent of Watchmode's episode changes feed, so
    // freshness is purely time-based: a title looked up recently, successfully,
    // and not flagged as missing keeps its answer. Availability moves on a
    // monthly cadence, so a day-old answer is still a good one — and on a
    // 12-hourly schedule this halves the TMDB traffic. A Watchmode-answered
    // movie uses the configured Watchmode window instead (see `movieTtlMs`).
    const fresh =
      !scope.force &&
      !!existing &&
      !existing.skipped &&
      !existing.streamingUnknown &&
      !existing.tmdbMissing &&
      !matchedElsewhere(existing.availabilityKey, answerKey) &&
      !!existing.providerSyncedAt &&
      now - existing.providerSyncedAt.getTime() < movieTtlMs(lookup);

    if (fresh) {
      result.movieSkipped++;
      result.movies++;
      if (existing!.onStreaming) result.onStreamingMovies++;
      // Metadata still refreshes (title, monitored, file state); the cached
      // availability columns are simply left untouched.
      await prisma.mediaItem.update({ where: key, data: { ...base, skipped: false } });
      return;
    }

    const answer =
      lookup.kind === "tmdb"
        ? await lookupMovieOnTmdb(lookup, movie, conn, result, errors, progress)
        : await lookupMovieOnWatchmode(lookup, movie, existing?.watchmodeId ?? null, conn, result, errors);

    const onStreaming = answer.streamingInfo.length > 0;
    if (onStreaming) result.onStreamingMovies++;
    result.movies++;

    const availabilityState = {
      skipped: false,
      tmdbMissing: answer.tmdbMissing,
      onStreaming,
      streamingUnknown: answer.streamingUnknown,
      streamingInfo: asJson(answer.streamingInfo),
      // Only start the freshness clock on a lookup that actually answered.
      providerSyncedAt: answer.streamingUnknown ? null : syncedAt,
      // Likewise only an answer moves the key. Left behind on a failure, it is
      // how the next success still knows the settings changed in between.
      ...(answer.streamingUnknown ? {} : { availabilityKey: answerKey }),
      ...nextAnswerHistory(
        existing,
        answer.streamingUnknown ? null : onStreaming,
        syncedAt,
        matchedElsewhere(existing?.availabilityKey, answerKey)
      ),
      ...(answer.watchmodeId !== undefined ? { watchmodeId: answer.watchmodeId } : {}),
    };

    await prisma.mediaItem.upsert({
      where: key,
      create: {
        connectionId: conn.id,
        type: "MOVIE",
        arrId: movie.id,
        ...base,
        ...availabilityState,
      },
      update: { ...base, ...availabilityState },
    });
  });

  // Anything this pass did not touch is no longer in Radarr. A scoped pass
  // never looked at the rest of the library, so it has no standing to say that.
  if (!scope.arrIds) {
    await prisma.mediaItem.deleteMany({
      where: { connectionId: conn.id, type: "MOVIE", lastSyncedAt: { lt: syncedAt } },
    });
  }
}

/**
 * What one movie's availability lookup produced, whichever provider answered.
 *
 * Deliberately not "the matched providers": the three flags are the part the
 * sweep acts on, and collapsing "we could not find out" into an empty provider
 * list is exactly the mistake that would unmonitor a library during an outage.
 */
interface MovieAvailability {
  streamingInfo: StreamingInfoEntry[];
  /** The lookup could not answer. Never treat this as "not on streaming". */
  streamingUnknown: boolean;
  /** TMDB reports the id as gone; the sweep may remove the movie from Radarr. */
  tmdbMissing: boolean;
  /**
   * The Watchmode id this movie resolved to, so the next sync skips the lookup.
   * `undefined` means "not this provider's business" and leaves the column
   * untouched — a stored id stays put across a switch to TMDB and back.
   */
  watchmodeId?: number | null;
}

/** Movie availability from TMDB's JustWatch-backed watch/providers data. */
async function lookupMovieOnTmdb(
  lookup: Extract<MovieLookup, { kind: "tmdb" }>,
  movie: RadarrMovie,
  conn: { name: string },
  result: SyncResult,
  errors: string[],
  progress: ProgressFn
): Promise<MovieAvailability> {
  let matched: MatchedTmdbProvider[] = [];
  let streamingUnknown = false;
  // TMDB says this id no longer exists (deleted/merged entry). Recorded here;
  // the sweep decides whether to remove it from Radarr. Sync stays read-only.
  let tmdbMissing = false;
  try {
    if (movie.tmdbId) {
      const availability = await lookup.tmdb.movieWatchProviders(movie.tmdbId);
      result.movieProviderCalls++;
      matched = matchTmdbProviders(
        availability,
        lookup.regions,
        lookup.providerIds,
        lookup.countedTypes
      );
    } else {
      // No TMDB id from Radarr -> we can't look it up. Mark unknown so the
      // sweep leaves it alone rather than re-monitoring.
      streamingUnknown = true;
    }
  } catch (e) {
    streamingUnknown = true;
    if (isTmdbNotFound(e)) {
      tmdbMissing = true;
      result.tmdbMissingMovies++;
      progress(
        "warn",
        `[${conn.name}] "${movie.title}" no longer exists on TMDB (id ${movie.tmdbId}).`
      );
    } else {
      errors.push(`[${conn.name}] ${movie.title}: ${(e as Error).message}`);
    }
  }

  return {
    // TMDB has no per-provider deep link, so the dashboard falls back to the
    // service's own search (see lib/dashboard.ts).
    streamingInfo: matched.map((m) => ({
      sourceId: m.providerId,
      name: m.name,
      type: m.type,
      region: m.region,
      logo: m.logo,
      webUrl: null,
    })),
    streamingUnknown,
    tmdbMissing,
  };
}

/**
 * Movie availability from Watchmode's title-level sources endpoint.
 *
 * One request per movie, and the same endpoint the TV path uses for provider
 * deep links — so unlike the TMDB answer this one arrives with `web_url`
 * already filled in, and the dashboard logos link straight to the film.
 *
 * Bounded by the freshness window in `syncRadarr` (the configured Watchmode
 * cache window, not TMDB's 24 hours, because every call here costs a credit)
 * plus the resolved id cached on the row, which keeps the metered `/search`
 * endpoint out of steady-state syncs.
 */
async function lookupMovieOnWatchmode(
  lookup: Extract<MovieLookup, { kind: "watchmode" }>,
  movie: RadarrMovie,
  knownWatchmodeId: number | null,
  conn: { name: string },
  result: SyncResult,
  errors: string[]
): Promise<MovieAvailability> {
  let watchmodeId = knownWatchmodeId;
  if (!watchmodeId) {
    try {
      watchmodeId = await lookup.wm.findTitleId({
        tmdbId: movie.tmdbId,
        imdbId: movie.imdbId,
        type: "movie",
        name: movie.title,
        year: movie.year,
        resolveLocal: lookupWatchmodeId,
      });
    } catch (e) {
      errors.push(`[${conn.name}] ${movie.title}: ${(e as Error).message}`);
    }
  }

  if (watchmodeId === null) {
    // Unmapped title: availability is genuinely unknown, not "not streaming".
    // tmdbMissing is cleared because nothing here consults TMDB — leaving a
    // stale flag set would let the sweep delete a movie on the word of a
    // provider this install no longer asks.
    return { streamingInfo: [], streamingUnknown: true, tmdbMissing: false, watchmodeId: null };
  }

  try {
    const sources = await lookup.wm.titleSources(watchmodeId, lookup.regions);
    result.movieProviderCalls++;
    const matched = matchSources(sources, lookup.serviceIds, lookup.countedTypes);
    return {
      streamingInfo: streamingInfoJson(matched, lookup.logos),
      streamingUnknown: false,
      tmdbMissing: false,
      watchmodeId,
    };
  } catch (e) {
    errors.push(`[${conn.name}] ${movie.title}: ${(e as Error).message}`);
    // Keep the resolved id: the lookup failed, the mapping did not.
    return { streamingInfo: [], streamingUnknown: true, tmdbMissing: false, watchmodeId };
  }
}

async function syncSonarr(
  conn: { id: number; name: string; baseUrl: string; apiKey: string },
  wm: WatchmodeClient,
  regions: string[],
  serviceIds: number[],
  countedTypes: string[],
  result: SyncResult,
  errors: string[],
  // Watchmode ids known to have changed since last sync (null = feed
  // unavailable → rely on the TTL alone).
  changedIds: Set<number> | null,
  // Streaming service id -> logo URL, for the dashboard tiles.
  logos: Map<number, string | null>,
  // Configured Watchmode cache window, already clamped (lib/watchmodeCache.ts).
  ttlMs: number,
  // The two newly-aired behaviours, from Settings.
  newEpisodes: NewEpisodeOptions,
  checkAbort: CheckAbort,
  scope: SyncScope = FULL_SCOPE
) {
  const client = new SonarrClient(conn.baseUrl, conn.apiKey);
  const seriesList = scope.arrIds
    ? await fetchScoped(scope.arrIds, (id) => client.getSeriesById(id), conn, "series", result)
    : await client.getSeries();
  const skipIds = await readSkipTagIds(client);
  const answerKey = availabilityKey("watchmode", regions, serviceIds, countedTypes);

  // One read of the existing snapshot for the whole connection, without the
  // episode rows: those are only needed for series we end up skipping, and
  // eagerly joining them loads the entire episode table on every sync.
  const existingRows = await prisma.mediaItem.findMany({
    where: { connectionId: conn.id, type: "TV", ...arrIdFilter(scope) },
    select: {
      id: true,
      arrId: true,
      watchmodeId: true,
      providerSyncedAt: true,
      providerLinksSyncedAt: true,
      streamingUnknown: true,
      streamingInfo: true,
      availabilityKey: true,
    },
  });
  const existingByArrId = new Map(existingRows.map((r) => [r.arrId, r]));

  // See syncRadarr: one timestamp for the pass, used to prune untouched rows.
  const syncedAt = new Date();
  const now = syncedAt.getTime();

  await mapWithConcurrency(seriesList, syncConcurrency(), async (series) => {
    // See syncRadarr: per title, and before the prune this pass would otherwise
    // reach with only part of the library looked at.
    await checkAbort();
    if (hasSkipTag(series.tags, skipIds)) {
      // Leave the show entirely alone: no Watchmode call, no availability
      // recorded, and its episode rows are dropped so the sweep can't act on
      // stale data.
      result.taggedSkipped++;
      result.series++;
      const existingSkipped = await prisma.mediaItem.upsert({
        where: { connectionId_type_arrId: { connectionId: conn.id, type: "TV", arrId: series.id } },
        create: {
          connectionId: conn.id,
          type: "TV",
          arrId: series.id,
          title: series.title,
          year: series.year ?? null,
          posterUrl: posterFromImages(series.images),
          tmdbId: series.tmdbId ?? null,
          imdbId: series.imdbId ?? null,
          tvdbId: series.tvdbId ?? null,
          monitored: series.monitored,
          skipped: true,
          onStreaming: false,
          streamingUnknown: true,
          streamingInfo: [],
          lastSyncedAt: syncedAt,
        },
        update: {
          title: series.title,
          year: series.year ?? null,
          posterUrl: posterFromImages(series.images),
          tmdbId: series.tmdbId ?? null,
          imdbId: series.imdbId ?? null,
          tvdbId: series.tvdbId ?? null,
          monitored: series.monitored,
          skipped: true,
          onStreaming: false,
          streamingUnknown: true,
          streamingInfo: [],
          totalEpisodes: 0,
          monitoredEpisodes: 0,
          streamingEpisodes: 0,
          lastSyncedAt: syncedAt,
        },
      });
      await prisma.episode.deleteMany({ where: { mediaId: existingSkipped.id } });
      return;
    }

    // Existing cached snapshot (for freshness + reusing streaming data).
    const existing = existingByArrId.get(series.id) ?? null;

    let watchmodeId: number | null = existing?.watchmodeId ?? null;
    // Resolve the Watchmode id from the local map (free) if not already known.
    if (!watchmodeId) {
      try {
        watchmodeId = await wm.findTitleId({
          tmdbId: series.tmdbId,
          imdbId: series.imdbId,
          type: "tv",
          name: series.title,
          year: series.year,
          resolveLocal: lookupWatchmodeId,
        });
      } catch (e) {
        errors.push(`[${conn.name}] ${series.title}: ${(e as Error).message}`);
      }
    }

    // Sonarr's episode list comes first, ahead of the skip decision, because
    // the newly-aired check below needs current air dates: an episode that
    // aired since the last sync is exactly the one the cached rows know least
    // about. Sonarr calls are local and free, and this one was made for every
    // series anyway — only its position moved.
    let arrEpisodes: SonarrEpisode[] = [];
    try {
      arrEpisodes = await client.getEpisodes(series.id);
    } catch (e) {
      errors.push(`[${conn.name}] ${series.title} episodes: ${(e as Error).message}`);
    }
    // Ignore specials (season 0) for streaming roll-ups.
    const realEpisodes = arrEpisodes.filter((e) => e.seasonNumber > 0);
    const candidates: NewEpisodeCandidate[] = realEpisodes.map((e) => ({
      seasonNumber: e.seasonNumber,
      episodeNumber: e.episodeNumber,
      airDateUtc: parseAirDate(e.airDateUtc),
    }));

    // Decide whether we can skip the (metered) Watchmode episodes call.
    const settingsChanged = matchedElsewhere(existing?.availabilityKey, answerKey);
    const fresh =
      !scope.force &&
      !settingsChanged &&
      !!existing?.providerSyncedAt &&
      now - existing.providerSyncedAt.getTime() < ttlMs;
    const changed =
      changedIds !== null && watchmodeId !== null && changedIds.has(watchmodeId);
    // The cache may answer only when: we have a prior successful pull, it's
    // still fresh, and the changes feed did NOT flag it (or the feed is
    // unavailable but data is fresh).
    const cacheAllows =
      !!existing && !existing.streamingUnknown && fresh && !changed && watchmodeId !== null;

    // The cached rows are read only when the cache is going to be consulted —
    // to answer from, and to see whether a newly aired episode overrides it.
    const cachedEpisodes = cacheAllows
      ? await prisma.episode.findMany({
          where: { mediaId: existing!.id },
          select: {
            seasonNumber: true,
            episodeNumber: true,
            onStreaming: true,
            streamingInfo: true,
            streamingUnknown: true,
            streamingInferred: true,
          },
        })
      : [];

    // A fresh cache still loses to a newly aired episode Watchmode has not
    // confirmed yet — see `newEpisodesAwaitingStreaming`. Only what Watchmode
    // itself confirmed counts here: an episode an earlier pass *assumed* on
    // streaming is precisely the one still waiting to be checked.
    let newEpisodeRecheck = false;
    if (cacheAllows && newEpisodes.recheck) {
      const confirmed = new Set(
        cachedEpisodes
          .filter((e) => e.onStreaming && !e.streamingUnknown && !e.streamingInferred)
          .map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
      );
      newEpisodeRecheck = newEpisodeRecheckDue(
        newEpisodesAwaitingStreaming(candidates, confirmed, now, newEpisodes.windowMs),
        existing!.providerSyncedAt!,
        now
      );
    }
    if (newEpisodeRecheck) result.tvNewEpisodeRechecks++;
    const canSkipWatchmode = cacheAllows && !newEpisodeRecheck;

    // Build a season×episode -> matched-sources map, either from a fresh
    // Watchmode pull or from the cached episode rows.
    const wmMap = new Map<string, ReturnType<typeof streamingInfoJson>>();
    /**
     * Every season×episode key Watchmode actually returned a record for,
     * whether or not its sources matched.
     *
     * `wmMap` cannot answer that: it only holds episodes with a *matching*
     * source, so a miss there covers both "Watchmode says this is not on your
     * services" and "Watchmode has never heard of this episode". Those are
     * different answers and only one of them is an answer.
     *
     * The distinction is not academic. Watchmode collapses a multi-part
     * finale into one record — 23 entries for a 24-episode season — so
     * Sonarr's trailing part number matches nothing. Recorded as
     * `onStreaming: false` that reads as a confident negative, which is enough
     * to deny the whole season in `planSeasons` and, through it, the series.
     * Recorded as unknown it is correctly ignored, the way an unaired episode
     * already is.
     */
    const wmSeen = new Set<string>();
    let streamingUnknown = false;

    if (canSkipWatchmode) {
      // Reuse cached streaming info — NO Watchmode call.
      result.tvSkipped++;
      for (const ep of cachedEpisodes) {
        // An assumed row is not a Watchmode answer, so it is not carried
        // forward as one: dropped here, it is either assumed afresh below (if
        // the setting is still on and the episode still qualifies) or read as
        // unknown. Carrying it would let an assumption outlive its window, and
        // would let it stand in for the confirmed predecessor the next new
        // episode needs.
        if (ep.streamingInferred) continue;
        const key = `${ep.seasonNumber}x${ep.episodeNumber}`;
        // The stored flag is what carries "Watchmode answered for this one"
        // across a cached pass; there is nothing else on the row that could.
        if (!ep.streamingUnknown) wmSeen.add(key);
        const info = (ep.streamingInfo as ReturnType<typeof streamingInfoJson> | null) ?? [];
        if (Array.isArray(info) && info.length) wmMap.set(key, info);
      }
    } else if (watchmodeId !== null) {
      // Pull fresh episode availability from Watchmode.
      try {
        const wmEpisodes = await wm.titleEpisodes(watchmodeId, regions);
        result.tvProviderCalls++;
        for (const ep of wmEpisodes) {
          const key = `${ep.season_number}x${ep.episode_number}`;
          wmSeen.add(key);
          const matched = matchSources(ep.sources, serviceIds, countedTypes);
          if (matched.length) wmMap.set(key, streamingInfoJson(matched, logos));
        }
      } catch (e) {
        streamingUnknown = true;
        errors.push(`[${conn.name}] ${series.title}: ${(e as Error).message}`);
      }
    } else {
      // No Watchmode id at all → availability genuinely unknown.
      streamingUnknown = true;
    }

    // Episodes assumed on streaming until Watchmode lists them
    // (`Settings.assumeNewEpisodesStream`): newly aired ones that borrow their
    // predecessor's services, and every unsettled episode of a season whose
    // settled episodes are all confirmed. `wmMap` holds only episodes Watchmode
    // matched to the user's services — assumed rows were dropped on the way in
    // — so it is exactly the "confirmed" set. Not attempted when the series
    // lookup failed: with no answer at all there is nothing to borrow from.
    // The predecessor rule goes first because its evidence is the nearer one;
    // the season rule only fills in what it left.
    const assumed = new Map<string, ReturnType<typeof streamingInfoJson>>();
    if (newEpisodes.assume && !streamingUnknown) {
      const confirmedKeys = new Set(wmMap.keys());
      const { windowMs } = newEpisodes;
      for (const a of newEpisodesAwaitingStreaming(candidates, confirmedKeys, now, windowMs)) {
        const borrowed = wmMap.get(a.previousKey);
        if (borrowed?.length) assumed.set(a.key, borrowed);
      }
      for (const a of seasonEpisodesAssumedStreaming(candidates, confirmedKeys, now, windowMs)) {
        if (assumed.has(a.key)) continue;
        const borrowed = wmMap.get(a.sourceKey);
        if (borrowed?.length) assumed.set(a.key, borrowed);
      }
    }
    result.tvAssumedEpisodes += assumed.size;

    let streamingEpisodes = 0;
    let monitoredEpisodes = 0;

    // Whether this series' streaming data is considered current.
    const pulledFresh = !canSkipWatchmode && watchmodeId !== null && !streamingUnknown;

    const mediaItem = await prisma.mediaItem.upsert({
      where: { connectionId_type_arrId: { connectionId: conn.id, type: "TV", arrId: series.id } },
      create: {
        connectionId: conn.id,
        type: "TV",
        arrId: series.id,
        title: series.title,
        year: series.year ?? null,
        posterUrl: posterFromImages(series.images),
        tmdbId: series.tmdbId ?? null,
        imdbId: series.imdbId ?? null,
        tvdbId: series.tvdbId ?? null,
        watchmodeId,
        monitored: series.monitored,
        skipped: false,
        lastSyncedAt: syncedAt,
        providerSyncedAt: pulledFresh ? syncedAt : null,
        availabilityKey: pulledFresh ? answerKey : null,
      },
      update: {
        title: series.title,
        year: series.year ?? null,
        posterUrl: posterFromImages(series.images),
        tmdbId: series.tmdbId ?? null,
        imdbId: series.imdbId ?? null,
        tvdbId: series.tvdbId ?? null,
        watchmodeId,
        monitored: series.monitored,
        skipped: false,
        lastSyncedAt: syncedAt,
        // Advance the provider timestamp only when we pulled fresh; leave it
        // untouched when skipping so the TTL keeps counting from the real pull.
        ...(pulledFresh ? { providerSyncedAt: syncedAt, availabilityKey: answerKey } : {}),
      },
    });

    // The rows below replace the stored ones, so each episode's answer and search
    // history has to be read out first or every sync would start it over. A few
    // narrow columns, for the reason sweepSonarr gives about `streamingInfo`.
    const histories = new Map(
      existing
        ? (
            await prisma.episode.findMany({
              where: { mediaId: existing.id },
              select: {
                arrEpisodeId: true,
                lastAnswer: true,
                answerChangedAt: true,
                lastSearchedAt: true,
                searchFirst: true,
              },
            })
          ).map((e) => [e.arrEpisodeId, e])
        : []
    );

    // Replace the episode snapshot atomically so a failure mid-loop can't
    // leave a series with a partial set of episodes.
    const episodeRows = realEpisodes.map((ep) => {
      const key = `${ep.seasonNumber}x${ep.episodeNumber}`;
      const confirmedSources = wmMap.get(key);
      const assumedSources = confirmedSources ? undefined : assumed.get(key);
      const matched = confirmedSources ?? assumedSources ?? [];
      const onStreaming = matched.length > 0;
      // Unknown when the whole series lookup failed, and also when it succeeded
      // but said nothing about this episode — see `wmSeen`. An assumed episode
      // is not unknown: it carries a (flagged) answer the sweep acts on like
      // any other.
      const episodeUnknown = assumedSources ? false : streamingUnknown || !wmSeen.has(key);
      if (onStreaming) streamingEpisodes++;
      if (ep.monitored) monitoredEpisodes++;
      return {
        mediaId: mediaItem.id,
        arrEpisodeId: ep.id,
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title ?? null,
        // Sonarr omits the date for an unannounced episode, and has been known
        // to send one it cannot parse; either way "unknown" is the honest
        // answer, and the sweep treats it as not yet aired.
        airDateUtc: parseAirDate(ep.airDateUtc),
        monitored: ep.monitored,
        hasFile: ep.hasFile,
        episodeFileId: ep.episodeFileId ?? null,
        onStreaming,
        streamingUnknown: episodeUnknown,
        streamingInferred: !!assumedSources,
        streamingInfo: asJson(matched),
        lastSearchedAt: histories.get(ep.id)?.lastSearchedAt ?? null,
        searchFirst: histories.get(ep.id)?.searchFirst ?? false,
        ...nextAnswerHistory(
          histories.get(ep.id),
          episodeUnknown || assumedSources ? null : onStreaming,
          syncedAt,
          settingsChanged
        ),
      };
    });

    await prisma.$transaction([
      prisma.episode.deleteMany({ where: { mediaId: mediaItem.id } }),
      prisma.episode.createMany({ data: episodeRows }),
    ]);

    const onStreaming = streamingEpisodes > 0;
    if (onStreaming) result.onStreamingSeries++;
    result.series++;

    // Series-level provider list (deduped across episodes) so the dashboard
    // tile can show one logo per streaming service.
    const seriesProviders = aggregateSeriesProviders(wmMap.values(), logos);

    // The dashboard links each logo to the show on that service, using
    // Watchmode's `web_url`. Per-episode `web_url`s are a paid-plan feature
    // (free plans return a placeholder that we discard), so fill any gaps from
    // the *title*-level sources endpoint, whose `web_url` is a real link on
    // every plan tier. Links we already persisted are reused for free.
    let linksComplete = applyProviderLinks(
      seriesProviders,
      storedProviderLinks(existing?.streamingInfo)
    );
    let providerLinksSyncedAt = existing?.providerLinksSyncedAt ?? null;
    if (
      onStreaming &&
      !linksComplete &&
      watchmodeId !== null &&
      providerLinksAreStale(providerLinksSyncedAt, now, ttlMs)
    ) {
      try {
        const titleSources = await wm.titleSources(watchmodeId, regions);
        result.tvLinkCalls++;
        providerLinksSyncedAt = syncedAt;
        linksComplete = applyProviderLinks(seriesProviders, providerLinkMap(titleSources));
      } catch (e) {
        // Non-fatal: the affected logos just render without a link.
        errors.push(`[${conn.name}] ${series.title} provider links: ${(e as Error).message}`);
      }
    }
    // Surface the one case the user can otherwise only diagnose by clicking a
    // logo: Watchmode gave us no deep link, so the logo isn't clickable.
    if (onStreaming && !linksComplete) result.tvMissingLinks++;

    await prisma.mediaItem.update({
      where: { id: mediaItem.id },
      data: {
        totalEpisodes: realEpisodes.length,
        monitoredEpisodes,
        streamingEpisodes,
        onStreaming,
        streamingUnknown,
        streamingInfo: asJson(seriesProviders),
        providerLinksSyncedAt,
      },
    });
  });

  // Anything this pass did not touch is no longer in Sonarr — see syncRadarr
  // for why a scoped pass must not draw that conclusion.
  if (!scope.arrIds) {
    await prisma.mediaItem.deleteMany({
      where: { connectionId: conn.id, type: "TV", lastSyncedAt: { lt: syncedAt } },
    });
  }
}

/* --------------------------- Scoped sync helpers -------------------------- */

/**
 * Which tag ids mean "leave this title alone" on one instance.
 *
 * Deliberately not caught. Carrying on without the list reads every `ss-skip`
 * title as an ordinary one, and the sweep would then delete files it was
 * explicitly told never to touch. A local *arr call, so it costs nothing against
 * the streaming APIs.
 */
async function readSkipTagIds(client: { getTags(): Promise<ArrTag[]> }): Promise<Set<number>> {
  try {
    return resolveSkipTagIds(await client.getTags());
  } catch (e) {
    throw new Error(`Could not read tags: ${(e as Error).message}`);
  }
}

/** Group targets into one scope per connection. */
function scopeByConnection(targets: SyncTarget[], force: boolean): Map<number, SyncScope> {
  const byConnection = new Map<number, Set<number>>();
  for (const t of targets) {
    const ids = byConnection.get(t.connectionId) ?? new Set<number>();
    ids.add(t.arrId);
    byConnection.set(t.connectionId, ids);
  }
  return new Map(
    [...byConnection].map(([connectionId, ids]) => [connectionId, { arrIds: [...ids], force }])
  );
}

/** A Prisma `where` fragment limiting a query to the scope's ids. */
function arrIdFilter(scope: SyncScope) {
  return scope.arrIds ? { arrId: { in: scope.arrIds } } : {};
}

/**
 * Fetch the named titles one by one, in place of the instance's full list.
 *
 * A title that has already been removed again (404) is dropped rather than
 * treated as an error: the webhook that named it is only ever a moment behind
 * the instance, and "you asked about something I deleted" is not a failure.
 */
async function fetchScoped<T>(
  arrIds: number[],
  fetchOne: (id: number) => Promise<T>,
  conn: { id: number; name: string },
  what: string,
  result: SyncResult
): Promise<T[]> {
  const out: T[] = [];
  for (const id of arrIds) {
    try {
      const item = await fetchOne(id);
      if (item) out.push(item);
    } catch (e) {
      if (e instanceof ArrError && e.status === 404) continue;
      result.errors.push(`[${conn.name}] ${what} ${id}: ${(e as Error).message}`);
      result.unrefreshedTitles.push({ connectionId: conn.id, arrId: id });
    }
  }
  return out;
}
