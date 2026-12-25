"use client";
import Box from "@mui/material/Box";
import type { SxProps, Theme } from "@mui/material/styles";
import { mergeAttributionDetails } from "@openmapx/core/attribution";
import { type ReactNode, useCallback, useContext, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DetailChromeContext } from "@/components/panels/sheet/mobileSheetShared";
import { useVisibleMapCredits } from "@/lib/visibleMapCredits";
import { AttributionDetails } from "./AttributionDetails";
import { AttributionRow } from "./AttributionRow";
import {
  AttributionGroupContext,
  type AttributionGroupContribution,
  type AttributionGroupPlacement,
} from "./attributionGroupContext";
import { projectPlaceListCredits } from "./placeListNotices";

/** Share one disclosure. Only opted-in place notices can leave a row. */
export function AttributionDetailsGroup({
  children,
  placement,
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
  const outlet = useContext(DetailChromeContext)?.listCreditsOutlet;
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
  const { entries, logos, listNotices, mapEligible } = useMemo(() => {
    const values = Array.from(
      new Set(members.values()),
      (snapshot) => JSON.parse(snapshot) as AttributionGroupContribution,
    );
    return {
      entries: mergeAttributionDetails(values.flatMap((value) => value.entries)),
      logos: values.flatMap((value) => value.logos),
      listNotices: [...new Set(values.flatMap((value) => value.listNotices ?? []))],
      mapEligible: values.every((value) => value.mapEligible),
    };
  }, [members]);
  const map = useVisibleMapCredits((state) => (listNotices.length ? state.credits : null));
  const { notices, covered } = useMemo(
    () => projectPlaceListCredits(listNotices, entries, mapEligible, map),
    [listNotices, entries, mapEligible, map],
  );
  const context = useMemo(() => ({ register, members }), [register, members]);
  return (
    <Box ref={owner} sx={{ display: "contents" }}>
      <AttributionGroupContext.Provider value={active ? context : null}>
        {children}
      </AttributionGroupContext.Provider>
      {active && (entries.length > 0 || logos.length > 0) && (
        <AttributionDetails
          entries={entries}
          logos={logos}
          fallbackFocusTarget={owner}
          renderTrigger={(trigger, open) => {
            if (covered && !open) return null;
            const row = (
              <AttributionRow
                inset
                notices={notices}
                label={label}
                action={trigger}
                sx={[
                  notices.length > 0 && {
                    position: "sticky",
                    bottom: 0,
                    zIndex: 1,
                    bgcolor: "background.paper",
                    borderTop: 1,
                    borderColor: "divider",
                  },
                  ...(Array.isArray(footerSx) ? footerSx : footerSx ? [footerSx] : []),
                ]}
              />
            );
            // The sheet's own scrollport can extend below the screen until
            // fully expanded. Only a visible notice needs the pinned slot.
            return placement === "footer" && notices.length && outlet
              ? createPortal(row, outlet)
              : row;
          }}
        />
      )}
    </Box>
  );
}
