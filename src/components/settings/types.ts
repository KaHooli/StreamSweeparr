/**
 * Shared shapes for the Settings screen.
 *
 * The settings page is a set of largely independent cards, each owning one
 * slice of configuration. They live in sibling files and share only this
 * module: the serialized settings payload and the small label maps that turn
 * provider category codes into something a person can read.
 */

import type { NotifyKind } from "@/lib/notifyKinds";

export interface SettingsDto {
  /**
   * A stored credential exists but could not be decrypted — in practice,
   * AUTH_SECRET changed since it was saved. The individual `…Set` flags below
   * all read false in that case, so this is what tells the difference between
   * "never configured" and "no longer readable".
   */
  secretsUnreadable: boolean;
  watchmodeApiKeySet: boolean;
  /**
   * How many Watchmode keys are stored. The keys themselves never reach the
   * browser, so the card renders one masked, numbered field per key and refers
   * to an untouched key by its position when saving.
   */
  watchmodeApiKeyCount: number;
  watchmodeApiKeyMax: number;
  watchmodePlan: "paid" | "free" | "unknown" | null;
  /**
   * How many days a Watchmode answer is kept before that title is looked up
   * again — the main lever on how many credits a sync spends, and the only one
   * on a free / developer key (no Changes API to shortcut the work).
   */
  watchmodeCacheDays: number;
  watchmodeCacheChoices: number[];
  seerrUrl: string;
  seerrApiKeySet: boolean;
  countries: string[];
  serviceIds: number[];
  countedTypes: string[];
  /**
   * Which provider answers movie availability. TV is always Watchmode; movies
   * default to TMDB because its API is free, leaving Watchmode credits for TV.
   */
  movieProvider: "TMDB" | "WATCHMODE";
  tmdbApiKeySet: boolean;
  tmdbRegions: string[];
  tmdbProviderIds: number[];
  tmdbCountedTypes: string[];
  deleteFiles: boolean;
  purgeUnmonitoredFiles: boolean;
  cancelQueuedDownloads: boolean;
  /** Look a series up again sooner while a newly aired episode is unconfirmed. */
  recheckNewEpisodes: boolean;
  /** Assume a newly aired episode follows its predecessor's services until confirmed. */
  assumeNewEpisodesStream: boolean;
  /** Most changes a LIVE sweep may make before it stops and asks. 0 = no limit. */
  sweepChangeLimit: number;
  sweepChangeLimitChoices: number[];
  /** Days a changed availability answer must stand before it is acted on. */
  streamingGraceDays: number;
  streamingGraceDayChoices: number[];
  /** Days a finished run's log is kept. 0 = forever. */
  runLogRetentionDays: number;
  runLogRetentionDayChoices: number[];
  notifyKind: NotifyKind;
  /** The URL itself never reaches the browser: it is the credential. */
  notifyUrlSet: boolean;
  notifyOnFailure: boolean;
  notifyOnDelete: boolean;
  searchAtEnd: boolean;
  /** Most indexer searches one sweep may make. 0 = no limit. */
  searchLimit: number;
  searchLimitChoices: number[];
  removeMissingTmdbMovies: boolean;
  applyChanges: boolean;
  sweepScheduleEnabled: boolean;
  sweepIntervalHours: number;
  sweepIntervalChoices: number[];
  sweepNextRunAt: string | null;
  sweepLastRunAt: string | null;
  sweepSchedulerDisabledByEnv: boolean;
  webhookEnabled: boolean;
  /**
   * The shared secret in full, not a `…Set` flag. It is only useful once it has
   * been pasted into Sonarr/Radarr, so the card has to be able to show it.
   */
  webhookToken: string;
  /** How long a newly added title waits before its sweep starts. */
  webhookSettleSeconds: number;
  feedEnabled: boolean;
  /** The feed key in full, for the same reason as `webhookToken`. */
  feedToken: string;
  localLoginEnabled: boolean;
  localLoginEffective: boolean;
  localLoginLock: { locked: boolean; reason: string | null };
  oidcEnabled: boolean;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecretSet: boolean;
  oidcButtonLabel: string;
  oidcButtonLabelDefault: string;
  oidcScopes: string;
  oidcAuthUrl: string;
  oidcTokenUrl: string;
  oidcUserinfoUrl: string;
  oidcAllowedUsers: string[];
  connections: { id: number; type: string; name: string; baseUrl: string; enabled: boolean; origin: string }[];
}

export interface Region {
  code: string;
  name: string;
  flag: string;
}

export interface Service {
  id: number;
  name: string;
  type: string;
  logo: string | null;
}

export interface ServiceGroup {
  country: string;
  services: Service[];
}

/** Props every settings card takes: current values, and a refresh callback. */
export interface CardProps {
  settings: SettingsDto;
  onChange: () => void;
}

/** Watchmode source types. */
export const TYPE_LABELS: Record<string, string> = {
  sub: "Subscription",
  free: "Free",
  purchase: "Purchase",
  rent: "Rent",
  tv_everywhere: "TV Everywhere",
};

// TMDB watch-provider categories.
export const TMDB_TYPE_LABELS: Record<string, string> = {
  flatrate: "Subscription",
  free: "Free",
  ads: "Free with ads",
  rent: "Rent",
  buy: "Buy",
};
