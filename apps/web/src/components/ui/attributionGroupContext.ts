"use client";

import type {
  AttributionDetail,
  AttributionLogoRef,
  VisibleAttribution,
} from "@openmapx/core/attribution";
import { createContext, useContext, useId, useLayoutEffect } from "react";

export interface AttributionGroupContribution {
  /** Only explicitly related rows can share an exact copy of a simple source credit. */
  collection?: "place" | "catalogue" | "address";
  notices?: readonly VisibleAttribution[];
  entries: readonly AttributionDetail[];
  logos: readonly AttributionLogoRef[];
}
export type AttributionGroupPlacement = "details" | "footer";
export const AttributionGroupContext = createContext<{
  register: (id: string, snapshot: string | null) => void;
  members: ReadonlyMap<string, string>;
  shared: ReadonlySet<string>;
} | null>(null);

/** Only an acknowledged, current contribution can yield its own disclosure to the owner. */
export function useGroupedAttributionDetails(
  contribution: AttributionGroupContribution,
  enabled: boolean,
) {
  const group = useContext(AttributionGroupContext);
  const register = group?.register;
  const id = useId();
  const snapshot =
    enabled && register && (contribution.entries.length || contribution.logos.length)
      ? JSON.stringify(contribution)
      : "";
  useLayoutEffect(() => {
    if (!register || !snapshot) return;
    register(id, snapshot);
    return () => register(id, null);
  }, [id, register, snapshot]);
  const grouped = Boolean(snapshot && group?.members.get(id) === snapshot);
  return { grouped, shared: grouped && group?.shared.has(snapshot) };
}
