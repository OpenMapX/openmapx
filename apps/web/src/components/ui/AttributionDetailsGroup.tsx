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
  const { entries, logos } = useMemo(() => {
    const values = Array.from(
      new Set(members.values()),
      (snapshot) => JSON.parse(snapshot) as AttributionGroupContribution,
    );
    return {
      entries: mergeAttributionDetails(values.flatMap((value) => value.entries)),
      logos: values.flatMap((value) => value.logos),
    };
  }, [members]);
  const context = useMemo(() => ({ register, members }), [register, members]);
  return (
    <Box ref={owner} sx={{ display: "contents" }}>
      <AttributionGroupContext.Provider value={active ? context : null}>
        {children}
      </AttributionGroupContext.Provider>
      {active && (entries.length > 0 || logos.length > 0) && (
        <AttributionRow
          inset
          notices={[]}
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
