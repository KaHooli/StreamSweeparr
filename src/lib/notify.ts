/**
 * Outbound notifications about finished runs.
 *
 * A scheduled sweep runs with nobody watching, so a failure used to be visible
 * only to someone who happened to open the Runs page. This sends one message per
 * run worth hearing about, to Discord, ntfy or any endpoint that accepts JSON.
 *
 * Bounded by the run lock: at most one request per finished run, and never a
 * retry. A notification that cannot be delivered is logged and dropped — it must
 * not turn a clean sweep into a failed one.
 *
 * Node-only: the URL is user-supplied, so it goes through `safeFetch`.
 */
import { getRawSettings } from "./db";
import { formatBytes } from "./systemInfo";
import { logger } from "./logger";
import { safeFetch } from "./safeFetch";
import { decryptSecret } from "./secrets";
import type { NotifyKind } from "./notifyKinds";

const log = logger("notify");

/** Discord rejects a message over 2000 characters outright. */
const MAX_BODY = 1800;

/** A finished run, as much of it as a notification needs. */
export interface FinishedRun {
  id: number;
  kind: "SWEEP" | "SYNC";
  status: "SUCCESS" | "FAILED" | "ABORTED";
  dryRun: boolean;
  held: boolean;
  error: string | null;
  deletedFiles: number;
  removedMovies: number;
  cancelledDownloads: number;
  reclaimedBytes: number;
}

export interface NotifyPreferences {
  notifyOnFailure: boolean;
  notifyOnDelete: boolean;
}

export interface Notification {
  event: "failed" | "held" | "deleted" | "test";
  title: string;
  message: string;
  run?: FinishedRun;
}

/**
 * Decide whether a finished run is worth a message, and what it says. Pure.
 *
 * An aborted run is silent: someone just pressed the button. So is a dry-run
 * that would have deleted something, because nothing was.
 */
export function notificationFor(run: FinishedRun, prefs: NotifyPreferences): Notification | null {
  if (run.status === "ABORTED") return null;
  const what = run.kind === "SWEEP" ? "Sweep" : "Sync";
  const done: string[] = [];
  if (!run.dryRun) {
    if (run.deletedFiles) {
      done.push(
        `${run.deletedFiles} file(s) deleted` +
          (run.reclaimedBytes ? ` (${formatBytes(run.reclaimedBytes)})` : "")
      );
    }
    if (run.removedMovies) done.push(`${run.removedMovies} movie(s) removed from Radarr`);
    if (run.cancelledDownloads) done.push(`${run.cancelledDownloads} download(s) cancelled`);
  }
  const summary = done.length ? `${done.join(", ")}.` : "";

  if (run.status === "FAILED") {
    if (!prefs.notifyOnFailure) return null;
    return {
      event: run.held ? "held" : "failed",
      title: run.held ? `${what} #${run.id} needs your approval` : `${what} #${run.id} failed`,
      message: [run.error ?? "Unknown error.", summary].filter(Boolean).join("\n"),
      run,
    };
  }
  if (!summary || !prefs.notifyOnDelete) return null;
  return { event: "deleted", title: `${what} #${run.id} finished`, message: summary, run };
}

/** The HTTP request one notification becomes, per service. Pure. */
export function notificationRequest(
  kind: NotifyKind,
  n: Notification
): { headers: Record<string, string>; body: string } {
  const message = n.message.length > MAX_BODY ? `${n.message.slice(0, MAX_BODY)}…` : n.message;
  if (kind === "ntfy") {
    // The titles built above are ASCII, which HTTP headers require. Anything a
    // library title could put in the text goes in the body.
    return {
      headers: { "Content-Type": "text/plain; charset=utf-8", Title: `StreamSweeparr: ${n.title}` },
      body: message,
    };
  }
  const json = { "Content-Type": "application/json" };
  if (kind === "discord") {
    return {
      headers: json,
      body: JSON.stringify({
        content: `**StreamSweeparr: ${n.title}**\n${message}`,
        // A title containing "@everyone" must not ping a whole server.
        allowed_mentions: { parse: [] },
      }),
    };
  }
  return {
    headers: json,
    body: JSON.stringify({ event: n.event, title: n.title, message, run: n.run ?? null }),
  };
}

/** Deliver one notification; throws, without ever naming the URL, if refused. */
export async function sendNotification(
  kind: NotifyKind,
  url: string,
  n: Notification
): Promise<void> {
  const res = await safeFetch(url, { method: "POST", ...notificationRequest(kind, n) });
  // `safeFetch` does not follow redirects, so a 3xx is a delivery that did not
  // happen and must not be reported as one.
  if (!res.ok) throw new Error(`The notification service answered HTTP ${res.status}.`);
}

/**
 * Tell the configured service about a finished run. Never throws.
 *
 * Reads the stored row rather than `getSettings()`, which creates it when
 * missing — a detached run ending is no reason to write to the database.
 */
export async function notifyRunFinished(run: FinishedRun): Promise<void> {
  try {
    const s = await getRawSettings();
    if (!s?.notifyUrl) return;
    const n = notificationFor(run, s);
    if (!n) return;
    const url = decryptSecret(s.notifyUrl, "notification URL");
    if (!url) return;
    await sendNotification(s.notifyKind as NotifyKind, url, n);
  } catch (e) {
    log.warn(`could not send a notification for run #${run.id}: ${(e as Error).message}`);
  }
}
