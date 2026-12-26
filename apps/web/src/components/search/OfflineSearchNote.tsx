"use client";

import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import type { OfflineSearchStatus } from "@/hooks/useOfflineSuggestions";

export interface OfflineSearchNoteProps {
  status: OfflineSearchStatus;
  /** Whether the areas have results; rows can also be saved or recent places. */
  hasResults: boolean;
}

/** Says what a search without a connection covers, above its rows. */
export function OfflineSearchNote({ status, hasResults }: OfflineSearchNoteProps) {
  const t = useTranslations("search");
  let note: string | null;
  switch (status.kind) {
    case "opening":
      note = null;
      break;
    case "no-areas":
      note = t("offlineNoAreas");
      break;
    case "preparing":
      note = t("offlineAreasPreparing", { share: status.done / status.total });
      break;
    case "incomplete":
      note = t("offlineAreasIncomplete");
      break;
    case "ready":
      note = t(hasResults ? "offlineAreasSearched" : "offlineNoResults");
  }
  return (
    <Typography
      role="status"
      variant="caption"
      component="div"
      sx={{ px: 2, py: note ? 1 : 0, color: "text.secondary" }}
    >
      {note}
    </Typography>
  );
}
