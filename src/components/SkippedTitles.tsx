"use client";

import { useIsAdmin } from "@/lib/useIsAdmin";
import type { DashboardSkipped } from "@/lib/dashboard";
import { SkipButton } from "./SkipButton";

/**
 * Titles left out of every sweep. They have no availability and so no place in
 * the grids above; without this list, "Never sweep" would make a title vanish
 * with no way back except Sonarr or Radarr.
 */
export function SkippedTitles({ titles }: { titles: DashboardSkipped[] }) {
  const isAdmin = useIsAdmin();
  if (!titles.length) return null;
  return (
    <details className="card" style={{ marginTop: 20 }}>
      <summary>Never swept ({titles.length})</summary>
      {titles.map((t) => (
        <div
          key={t.id}
          style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}
        >
          <span style={{ flex: 1 }}>
            {t.title} <span className="muted">{t.year ?? ""}</span>
          </span>
          <span className="chip">{t.type === "TV" ? "TV" : "Movie"}</span>
          {isAdmin && <SkipButton id={t.id} title={t.title} skip={false} />}
        </div>
      ))}
    </details>
  );
}
