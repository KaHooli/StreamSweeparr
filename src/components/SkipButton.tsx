"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { postJson } from "@/lib/fetcher";

/**
 * Take one title out of the sweep, or put it back, by adding or removing the
 * `ss-skip` tag in Sonarr/Radarr.
 *
 * The tag is the only record of the choice, so doing it here and doing it in
 * Sonarr are the same thing and cannot disagree.
 */
export function SkipButton({ id, title, skip }: { id: number; title: string; skip: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const click = async () => {
    setBusy(true);
    setError(null);
    try {
      await postJson(`/api/media/${id}/skip`, { skip });
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const label = skip ? "Never sweep" : "Sweep again";
  return (
    <div style={{ marginTop: 8 }}>
      <button
        type="button"
        className="btn sm ghost"
        onClick={click}
        disabled={busy}
        aria-label={`${label}: ${title}`}
        title={skip ? "Adds the ss-skip tag" : "Removes the ss-skip tag"}
      >
        {busy ? <span className="spin" /> : null} {label}
      </button>
      {error && (
        <div className="err-text" role="alert" style={{ fontSize: 12 }}>
          {error}
        </div>
      )}
    </div>
  );
}
