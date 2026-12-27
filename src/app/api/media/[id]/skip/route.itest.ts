import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

/** "Never sweep this", against a real database with the *arr tag call stubbed. */

let cookieValue: string | undefined;
const tagged: unknown[][] = [];
let fail = false;

vi.mock("next/headers", () => ({
  cookies: () => ({ get: () => (cookieValue ? { value: cookieValue } : undefined) }),
}));
vi.mock("@/lib/arr", async (importActual) => {
  const client = (app: string) =>
    class {
      async setSkipTag(...args: unknown[]) {
        if (fail) throw new Error("unreachable");
        tagged.push([app, ...args]);
      }
    };
  return {
    ...(await importActual<typeof import("@/lib/arr")>()),
    SonarrClient: client("sonarr"),
    RadarrClient: client("radarr"),
  };
});

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { createSession } from "@/lib/session";
import { POST } from "./route";
import { resetDatabase, makeConnection, makeEpisode, makeMediaItem } from "@/test/dbHelpers";

beforeEach(async () => {
  await resetDatabase();
  cookieValue = undefined;
  tagged.length = 0;
  fail = false;
});
afterAll(async () => {
  await prisma.$disconnect();
});

async function signIn(role: "ADMIN" | "USER") {
  const user = await prisma.user.create({ data: { username: role, role, passwordHash: "x" } });
  cookieValue = await createSession(user, "local");
}
const post = (id: number, body: unknown) =>
  POST(new NextRequest(`http://t/api/media/${id}/skip`, { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: String(id) }),
  });

async function show() {
  const conn = await makeConnection({ type: "SONARR" });
  const item = await makeMediaItem(conn.id, { type: "TV", arrId: 42, onStreaming: true });
  await makeEpisode(item.id, { onStreaming: true });
  return item;
}

describe("POST /api/media/{id}/skip", () => {
  it("is for administrators only", async () => {
    const item = await show();
    expect((await post(item.id, { skip: true })).status).toBe(401);
    await signIn("USER");
    expect((await post(item.id, { skip: true })).status).toBe(403);
    expect(tagged).toEqual([]);
  });

  it("tags the title and takes it out of the snapshot the sweep reads", async () => {
    await signIn("ADMIN");
    const item = await show();
    expect((await post(item.id, { skip: true })).status).toBe(200);
    expect(tagged).toEqual([["sonarr", 42, true]]);
    const row = await prisma.mediaItem.findFirstOrThrow();
    expect(row).toMatchObject({ skipped: true, onStreaming: false, streamingUnknown: true });
    expect(await prisma.episode.count()).toBe(0);

    await post(item.id, { skip: false });
    // Back in, but unknown until a sync has looked it up.
    expect(await prisma.mediaItem.findFirstOrThrow()).toMatchObject({
      skipped: false,
      streamingUnknown: true,
    });
  });

  it("changes nothing while a run is live, or when the tag could not be set", async () => {
    await signIn("ADMIN");
    const item = await show();
    fail = true;
    expect((await post(item.id, { skip: true })).status).toBe(502);
    fail = false;
    await prisma.runLog.create({ data: { status: "RUNNING" } });
    expect((await post(item.id, { skip: true })).status).toBe(409);
    expect(tagged).toEqual([]);
    expect((await prisma.mediaItem.findFirstOrThrow()).skipped).toBe(false);
  });
});
