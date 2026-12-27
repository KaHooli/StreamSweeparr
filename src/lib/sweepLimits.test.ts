import { describe, it, expect } from "vitest";
import { isSettling, limitedChanges, nextAnswerHistory, retentionCutoff } from "@/lib/sweepLimits";

const T0 = new Date("2026-01-01T00:00:00Z");
const T1 = new Date("2026-01-05T00:00:00Z");

describe("nextAnswerHistory", () => {
  it("does not start the clock on a first answer", () => {
    expect(nextAnswerHistory(null, true, T1, false)).toEqual({ lastAnswer: true, answerChangedAt: null });
  });

  it("starts it on a flip and leaves it alone on a repeat", () => {
    const flipped = nextAnswerHistory({ lastAnswer: true, answerChangedAt: null }, false, T0, false);
    expect(flipped).toEqual({ lastAnswer: false, answerChangedAt: T0 });
    expect(nextAnswerHistory(flipped, false, T1, false)).toEqual(flipped);
  });

  it("passes history through a non-answer", () => {
    const prev = { lastAnswer: false, answerChangedAt: T0 };
    expect(nextAnswerHistory(prev, null, T1, false)).toEqual(prev);
  });

  it("does not start it when the user's own settings caused the flip", () => {
    expect(nextAnswerHistory({ lastAnswer: true, answerChangedAt: T0 }, false, T1, true)).toEqual({
      lastAnswer: false,
      answerChangedAt: null,
    });
  });
});

describe("isSettling", () => {
  it("holds until the period is up, and never when it is off", () => {
    expect(isSettling(T0, 5, T1)).toBe(true);
    expect(isSettling(T0, 4, T1)).toBe(false);
    expect(isSettling(T0, 0, T0)).toBe(false);
    expect(isSettling(null, 5, T1)).toBe(false);
  });
});

it("counts everything that destroys or downloads, once", () => {
  expect(
    limitedChanges({
      deletedFiles: 1,
      removedMovies: 10,
      cancelledDownloads: 100,
      remonitoredMovies: 1000,
      remonitoredEps: 10000,
    })
  ).toBe(11111);
});

it("keeps every run when retention is 0", () => {
  expect(retentionCutoff(0, T1)).toBeNull();
  expect(retentionCutoff(4, T1)).toEqual(T0);
});
