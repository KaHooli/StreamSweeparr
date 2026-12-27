import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { RUNS_LISTED } from "@/lib/jobs";
import { requireSession, withGuard } from "@/lib/auth";

export const dynamic = "force-dynamic";

export const GET = withGuard(requireSession, async () => {
  const runs = await prisma.runLog.findMany({
    orderBy: { startedAt: "desc" },
    take: RUNS_LISTED,
  });
  return NextResponse.json({ runs });
});
