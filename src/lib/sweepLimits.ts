/**
 * The rules bounding what a sweep may do unattended: how many changes it may
 * make, how long a changed answer must stand first, and how long its log is
 * kept.
 *
 * No I/O and no Node built-ins, so the settings cards can share the choices with
 * the API that validates them.
 */

export const MAX_CHANGE_LIMIT = 100_000;
export const MAX_SEARCH_LIMIT = 100_000;
export const CHANGE_LIMIT_CHOICES = [0, 10, 25, 50, 100, 250, 500, 1000] as const;
export const SEARCH_LIMIT_CHOICES = [0, 10, 25, 50, 100, 250, 500] as const;

export const MAX_GRACE_DAYS = 30;
export const GRACE_DAY_CHOICES = [0, 1, 2, 3, 5, 7, 14, 30] as const;

export const MAX_RETENTION_DAYS = 3650;
export const RETENTION_DAY_CHOICES = [0, 7, 30, 90, 180, 365] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The run counters the change limit weighs. */
export interface LimitedCounts {
  deletedFiles: number;
  removedMovies: number;
  cancelledDownloads: number;
  remonitoredMovies: number;
  remonitoredEps: number;
}

/**
 * How many changes count towards the limit.
 *
 * The ones that cost something to get wrong: anything destroyed, and anything
 * re-monitored, which is a download about to start. Unmonitoring is left out: it
 * is a flag the next sweep can put back, and it is also what every sweep does
 * most of, so counting it would drown the signal.
 */
export function limitedChanges(c: LimitedCounts): number {
  return (
    c.deletedFiles +
    c.removedMovies +
    c.cancelledDownloads +
    c.remonitoredMovies +
    c.remonitoredEps
  );
}

/** The last definite answer about a title, and when it last flipped. */
export interface AnswerHistory {
  lastAnswer: boolean | null;
  answerChangedAt: Date | null;
}

/**
 * Carry a title's answer history across one sync.
 *
 * `answer` is null when the provider said nothing this time, or the row holds an
 * assumption: neither is evidence, so the history passes through and an outage
 * in the middle of a grace period does not restart it.
 *
 * Only a flip starts the clock. A first answer has nothing to wait out — making
 * it wait would stop a newly added title being swept on add — and neither does
 * a flip under different settings (`settingsChanged`): dropping a service is the
 * user's decision, not a licensing gap that might close again.
 */
export function nextAnswerHistory(
  prev: AnswerHistory | null | undefined,
  answer: boolean | null,
  at: Date,
  settingsChanged: boolean
): AnswerHistory {
  const before: AnswerHistory = {
    lastAnswer: prev?.lastAnswer ?? null,
    answerChangedAt: settingsChanged ? null : (prev?.answerChangedAt ?? null),
  };
  if (answer === null) return before;
  if (before.lastAnswer === null || settingsChanged) {
    return { lastAnswer: answer, answerChangedAt: null };
  }
  if (before.lastAnswer === answer) return before;
  return { lastAnswer: answer, answerChangedAt: at };
}

/** Whether a title's answer changed too recently to act on. */
export function isSettling(changedAt: Date | null, graceDays: number, now: Date): boolean {
  if (!changedAt || graceDays <= 0) return false;
  return now.getTime() - changedAt.getTime() < graceDays * DAY_MS;
}

/** The instant before which a finished run is old enough to delete, or null to keep all. */
export function retentionCutoff(days: number, now: Date): Date | null {
  return days > 0 ? new Date(now.getTime() - days * DAY_MS) : null;
}
