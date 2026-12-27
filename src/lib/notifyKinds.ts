/**
 * The notification services on offer. Apart from `lib/notify.ts` because the
 * settings card needs the list and that module is Node-only.
 */
export const NOTIFY_KINDS = ["discord", "ntfy", "webhook"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export const NOTIFY_LABELS: Record<NotifyKind, string> = {
  discord: "Discord",
  ntfy: "ntfy",
  webhook: "Webhook (JSON)",
};

export const NOTIFY_PLACEHOLDERS: Record<NotifyKind, string> = {
  discord: "https://discord.com/api/webhooks/…",
  ntfy: "https://ntfy.sh/your-topic",
  webhook: "https://example.com/hook",
};
