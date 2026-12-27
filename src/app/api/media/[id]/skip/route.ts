import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { SonarrClient, RadarrClient } from "@/lib/arr";
import { requireAdmin, withGuard } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { hasLiveRun } from "@/lib/jobs";
import { decryptConnection } from "@/lib/secrets";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const bodySchema = z.object({ skip: z.boolean() });

/**
 * Take a title out of the sweep, or put it back, by tagging it in Sonarr/Radarr.
 *
 * Refused while a run is live. A sweep reads its titles up front, so one tagged
 * half way through could still have its files deleted after the UI had said it
 * would never be touched.
 */
export const POST = withGuard(requireAdmin, async (_session, req: NextRequest, ctx: Ctx) => {
  const id = Number((await ctx.params).id);
  if (!Number.isInteger(id)) return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const { skip } = parsed.data;

  const item = await prisma.mediaItem.findUnique({
    where: { id },
    include: { connection: true },
  });
  if (!item) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (await hasLiveRun()) {
    return NextResponse.json(
      { error: "A sync or sweep is running. Try again when it has finished." },
      { status: 409 }
    );
  }

  const conn = decryptConnection(item.connection);
  try {
    const client =
      item.type === "TV"
        ? new SonarrClient(conn.baseUrl, conn.apiKey)
        : new RadarrClient(conn.baseUrl, conn.apiKey);
    await client.setSkipTag(item.arrId, skip);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }

  // The state the next sync would write, so the dashboard is right immediately.
  // A title coming back has no answer until then, and unknown is what keeps the
  // sweep off it in the meantime.
  await prisma.$transaction([
    prisma.mediaItem.update({
      where: { id },
      data: {
        skipped: skip,
        onStreaming: false,
        streamingUnknown: true,
        streamingInfo: [],
        providerSyncedAt: null,
        lastAnswer: null,
        answerChangedAt: null,
        totalEpisodes: 0,
        monitoredEpisodes: 0,
        streamingEpisodes: 0,
      },
    }),
    prisma.episode.deleteMany({ where: { mediaId: id } }),
  ]);
  return NextResponse.json({ ok: true });
});
