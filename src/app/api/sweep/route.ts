import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { runSweep } from "@/lib/sweep";
import { RunLockError } from "@/lib/jobs";
import { requireAdmin, withGuard } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Kick off a sweep run in the background. Returns the runId immediately;
// poll GET /api/runs/{id} for live progress.
//
// `ignoreChangeLimit` is the admin approving a sweep the change limit held. It
// covers this one run; the limit applies again to the next.
const bodySchema = z.object({ ignoreChangeLimit: z.boolean().optional() });

export const POST = withGuard(requireAdmin, async (_session, req: NextRequest) => {
  // The plain "Run sweep" button sends no body at all.
  const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  try {
    const runId = await runSweep("manual", parsed.data);
    return NextResponse.json({ ok: true, runId });
  } catch (e) {
    if (e instanceof RunLockError) {
      return NextResponse.json(
        { ok: false, error: "A run is already in progress.", runId: e.runningId },
        { status: 409 }
      );
    }
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
});
