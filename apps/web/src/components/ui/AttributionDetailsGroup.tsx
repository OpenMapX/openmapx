"use client";
import Box from "@mui/material/Box";
import type { SxProps, Theme } from "@mui/material/styles";
import { mergeAttributionDetails } from "@openmapx/core/attribution";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { AttributionDetails } from "./AttributionDetails";
import { AttributionRow } from "./AttributionRow";
import {
  AttributionGroupContext,
  type AttributionGroupContribution,
  type AttributionGroupPlacement,
} from "./attributionGroupContext";

/** Every participating result keeps its permanent notices. Only the disclosure is shared. */
export function AttributionDetailsGroup({
  children,
  label,
  footerSx,
  active = true,
}: {
  children: ReactNode;
  placement?: AttributionGroupPlacement;
  active?: boolean;
  label?: string;
  footerSx?: SxProps<Theme>;
}) {
  const [members, setMembers] = useState(new Map<string, string>());
  const owner = useRef<HTMLDivElement>(null);
  const register = useCallback((id: string, snapshot: string | null) => {
    setMembers((previous) => {
      if ((previous.get(id) ?? null) === snapshot) return previous;
      const next = new Map(previous);
      if (snapshot) next.set(id, snapshot);
      else next.delete(id);
      return next;
    });
  }, []);
  const { entries, logos, shared, notices } = useMemo(() => {
    // Share only identical contributions from a single kind of list row.
    // Replacing or unmounting a row revokes its acknowledgement before paint.
    const counts = new Map<string, number>();
    for (const snapshot of members.values()) counts.set(snapshot, (counts.get(snapshot) ?? 0) + 1);
    const values: AttributionGroupContribution[] = [];
    const shared = new Set<string>();
    const notices = Array.from(counts).flatMap(([snapshot, count]) => {
      const contribution = JSON.parse(snapshot) as AttributionGroupContribution;
      values.push(contribution);
      if (count < 2) return [];
      if (!contribution.collection || !contribution.notices?.length) return [];
      shared.add(snapshot);
      return contribution.notices;
    });
    return {
      shared,
      notices,
      entries: mergeAttributionDetails(values.flatMap((value) => value.entries)),
      logos: values.flatMap((value) => value.logos),
    };
  }, [members]);
  const context = useMemo(() => ({ register, members, shared }), [register, members, shared]);
  return (
    <Box ref={owner} sx={{ display: "contents" }}>
      <AttributionGroupContext.Provider value={active ? context : null}>
        {children}
      </AttributionGroupContext.Provider>
      {active && (entries.length > 0 || logos.length > 0) && (
        <AttributionRow
          inset
          notices={notices}
          label={label}
          sx={footerSx}
          action={
            <AttributionDetails entries={entries} logos={logos} fallbackFocusTarget={owner} />
          }
        />
      )}
    </Box>
  );
}
