"use client";

import { useState } from "react";
import { postJson, sendJson } from "@/lib/fetcher";
import {
  NOTIFY_KINDS,
  NOTIFY_LABELS,
  NOTIFY_PLACEHOLDERS,
  type NotifyKind,
} from "@/lib/notifyKinds";
import { useSyncedState } from "@/lib/useSyncedState";
import type { CardProps } from "./types";
import { Toggle } from "./Toggle";

export function NotificationsCard({ settings, onChange }: CardProps) {
  const [kind, setKind] = useSyncedState<NotifyKind>(settings.notifyKind);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const act = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await work();
      if (done) setMsg({ kind: "ok", text: done });
      onChange();
    } catch (e) {
      setMsg({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const patch = (body: Record<string, unknown>) => sendJson("PATCH", "/api/settings", body);

  // The stored URL belongs to the stored service. Saving a new service on its
  // own would post one service's format to another's address.
  const kindChanged = kind !== settings.notifyKind;
  const canSave = !!url || (kindChanged && !settings.notifyUrlSet);

  return (
    <div className="card" style={{ marginBottom: 20 }}>
      <div className="section-title" style={{ marginTop: 0 }}>
        <h2 style={{ fontSize: 18 }}>Notifications</h2>
        <span className="count">
          {settings.notifyUrlSet ? NOTIFY_LABELS[settings.notifyKind] : "off"}
        </span>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>
        Get a message when a run needs attention, so you don&rsquo;t have to check the Runs page.
      </p>
      <div className="row">
        <div className="field">
          <label htmlFor="notify-kind">Send to</label>
          <select
            id="notify-kind"
            className="select"
            value={kind}
            onChange={(e) => setKind(e.target.value as NotifyKind)}
          >
            {NOTIFY_KINDS.map((k) => (
              <option key={k} value={k}>
                {NOTIFY_LABELS[k]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="notify-url">URL</label>
          <input
            id="notify-url"
            className="input"
            type="password"
            autoComplete="off"
            placeholder={
              settings.notifyUrlSet && !kindChanged ? "•••••••• (saved)" : NOTIFY_PLACEHOLDERS[kind]
            }
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          {kindChanged && settings.notifyUrlSet && (
            <div className="hint">Enter the {NOTIFY_LABELS[kind]} URL to switch.</div>
          )}
        </div>
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button
          className="btn primary"
          style={{ flex: "0 0 auto" }}
          disabled={busy || !canSave}
          onClick={() =>
            act(async () => {
              await patch({ notifyKind: kind, ...(url ? { notifyUrl: url } : {}) });
              setUrl("");
            }, "Saved.")
          }
        >
          Save
        </button>
        <button
          className="btn"
          style={{ flex: "0 0 auto" }}
          disabled={busy || !settings.notifyUrlSet}
          onClick={() => act(() => postJson("/api/notifications/test"), "Test message sent.")}
        >
          Send a test
        </button>
        {settings.notifyUrlSet && (
          <button
            className="btn ghost"
            style={{ flex: "0 0 auto" }}
            disabled={busy}
            onClick={() => act(() => patch({ clearNotifyUrl: true }), "Notifications turned off.")}
          >
            Turn off
          </button>
        )}
      </div>
      {msg && (
        <div className={`banner ${msg.kind}`} style={{ marginTop: 12 }}>
          {msg.text}
        </div>
      )}
      <Toggle
        title="When a run fails"
        desc="Includes a sweep stopped by the change limit."
        checked={settings.notifyOnFailure}
        onChange={(v) => void act(() => patch({ notifyOnFailure: v }))}
      />
      <Toggle
        title="When a sweep deletes something"
        desc="Files deleted, movies removed from Radarr or downloads cancelled. Never sent for a dry-run."
        checked={settings.notifyOnDelete}
        onChange={(v) => void act(() => patch({ notifyOnDelete: v }))}
      />
    </div>
  );
}
