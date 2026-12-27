import { describe, it, expect, vi, beforeEach } from "vitest";

const getRawSettings = vi.fn();
const safeFetch = vi.fn();
vi.mock("./db", () => ({ getRawSettings: () => getRawSettings() }));
vi.mock("./safeFetch", () => ({ safeFetch: (...a: unknown[]) => safeFetch(...a) }));

import {
  notificationFor,
  notificationRequest,
  notifyRunFinished,
  type FinishedRun,
} from "@/lib/notify";

const run = (over: Partial<FinishedRun> = {}): FinishedRun => ({
  id: 7,
  kind: "SWEEP",
  status: "SUCCESS",
  dryRun: false,
  held: false,
  error: null,
  deletedFiles: 0,
  removedMovies: 0,
  cancelledDownloads: 0,
  reclaimedBytes: 0,
  ...over,
});
const all = { notifyOnFailure: true, notifyOnDelete: true };

beforeEach(() => {
  getRawSettings.mockReset();
  safeFetch.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
});

describe("notificationFor", () => {
  it("speaks up for deletions, failures and held sweeps", () => {
    const deleted = notificationFor(run({ deletedFiles: 3, reclaimedBytes: 5e9 }), all);
    expect(deleted).toMatchObject({ event: "deleted", message: "3 file(s) deleted (5.0 GB)." });
    expect(notificationFor(run({ status: "FAILED", error: "boom" }), all)).toMatchObject({
      event: "failed",
      message: "boom",
    });
    expect(notificationFor(run({ status: "FAILED", held: true, error: "x" }), all)?.event).toBe("held");
  });

  it("stays quiet about nothing, dry-runs, aborts and whatever is switched off", () => {
    expect(notificationFor(run(), all)).toBeNull();
    expect(notificationFor(run({ dryRun: true, deletedFiles: 3 }), all)).toBeNull();
    expect(notificationFor(run({ status: "ABORTED", deletedFiles: 3 }), all)).toBeNull();
    expect(notificationFor(run({ deletedFiles: 1 }), { ...all, notifyOnDelete: false })).toBeNull();
    expect(notificationFor(run({ status: "FAILED" }), { ...all, notifyOnFailure: false })).toBeNull();
  });
});

describe("notificationRequest", () => {
  const n = { event: "failed" as const, title: "Sweep #7 failed", message: "@everyone é" };

  it("stops Discord pinging anyone, and fits its length limit", () => {
    const body = JSON.parse(notificationRequest("discord", { ...n, message: "x".repeat(9000) }).body);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content.length).toBeLessThanOrEqual(2000);
  });

  it("keeps library text out of ntfy's headers, which must be ASCII", () => {
    const r = notificationRequest("ntfy", n);
    expect(() => new Headers(r.headers)).not.toThrow();
    expect(r.body).toBe("@everyone é");
  });

  it("gives a generic webhook the run itself", () => {
    const r = run({ deletedFiles: 1 });
    expect(JSON.parse(notificationRequest("webhook", { ...n, run: r }).body)).toMatchObject({
      event: "failed",
      run: { id: 7, deletedFiles: 1 },
    });
  });
});

describe("notifyRunFinished", () => {
  const failed = run({ status: "FAILED", error: "boom" });

  it("sends nothing until a URL is saved", async () => {
    getRawSettings.mockResolvedValue({ ...all, notifyUrl: null });
    await notifyRunFinished(failed);
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("never throws, and never logs the URL", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    getRawSettings.mockResolvedValue({ ...all, notifyKind: "ntfy", notifyUrl: "https://n.test/secret" });
    safeFetch.mockResolvedValue(new Response(null, { status: 302 }));
    await expect(notifyRunFinished(failed)).resolves.toBeUndefined();
    expect(safeFetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(spy.mock.calls)).toContain("302");
    expect(JSON.stringify(spy.mock.calls)).not.toContain("secret");
    spy.mockRestore();
  });
});
