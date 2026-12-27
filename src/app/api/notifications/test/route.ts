import { NextResponse } from "next/server";
import { requireAdmin, withGuard } from "@/lib/auth";
import { getSettings } from "@/lib/db";
import { sendNotification } from "@/lib/notify";
import type { NotifyKind } from "@/lib/notifyKinds";

export const dynamic = "force-dynamic";

/** Send a message to the saved destination, so a typo is found before a failure. */
export const POST = withGuard(requireAdmin, async () => {
  const s = await getSettings();
  if (!s.notifyUrl) {
    return NextResponse.json({ error: "Save a notification URL first." }, { status: 400 });
  }
  try {
    await sendNotification(s.notifyKind as NotifyKind, s.notifyUrl, {
      event: "test",
      title: "test message",
      message: "Notifications are working.",
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
});
