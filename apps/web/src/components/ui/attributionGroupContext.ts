"use client";

import type { AttributionDetail, AttributionLogoRef } from "@openmapx/core/attribution";
import { createContext, useId, useLayoutEffect, useSyncExternalStore } from "react";

import type { NoticeScope } from "./sharedNotices";

export interface AttributionGroupContribution {
  entries: readonly AttributionDetail[];
  logos: readonly AttributionLogoRef[];
  sharedNotices?: readonly string[];
  mapEligible?: boolean;
}
export type AttributionGroupPlacement = "details" | "footer";
interface AttributionGroup {
  register: (id: string, snapshot: string | null) => void;
  shareNotices?: NoticeScope;
}
export const AttributionGroupContext = createContext<AttributionGroup | null>(null);

const noopSubscribe = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

/** Only an active, client-mounted group can own a row's disclosure. */
export function useGroupedAttributionDetails(
  contribution: AttributionGroupContribution,
  group: AttributionGroup | null,
) {
  const register = group?.register;
  const id = useId();
  const snapshot =
    register && (contribution.entries.length || contribution.logos.length)
      ? JSON.stringify(contribution)
      : "";
  useLayoutEffect(() => {
    if (!register || !snapshot) return;
    register(id, snapshot);
    return () => register(id, null);
  }, [id, register, snapshot]);
  // During SSR, layout effects do not run so the group footer is empty; keep
  // each strip's own disclosure until mounted on the client.
  const client = useSyncExternalStore(noopSubscribe, getClientSnapshot, getServerSnapshot);
  const grouped = Boolean(client && snapshot);
  return { grouped };
}
