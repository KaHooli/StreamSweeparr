"use client";

import useSWR from "swr";
import { fetcher } from "./fetcher";

/**
 * Whether the signed-in user is an administrator; false until that is known.
 *
 * For deciding what to *show*. Every admin action is enforced by its own route,
 * so this only spares other users a button that would answer with a 403.
 */
export function useIsAdmin(): boolean {
  const { data } = useSWR<{ user: { role: "ADMIN" | "USER" } | null }>(
    "/api/auth/session",
    fetcher
  );
  return data?.user?.role === "ADMIN";
}
