"use client";

import LockIcon from "@mui/icons-material/Lock";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { sharedListIds, useListGrants, useShares } from "@openmapx/core";
import { useTranslations } from "next-intl";

/**
 * Whether a list is private or shared, and how many places it holds. A list is
 * shared while an unexpired share link names it or another account has access;
 * until that is known only the count shows, so a shared list never flashes as
 * private.
 */
export function ListSharingStatus({ listId, placeCount }: { listId: string; placeCount: number }) {
  const t = useTranslations("saved");
  const { data: shares } = useShares();
  const { data: grants } = useListGrants();
  const shared = sharedListIds(shares, grants)?.has(listId);
  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
      {shared === false && <LockIcon fontSize="inline" sx={{ color: "text.secondary" }} />}
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {shared === undefined ? "" : `${shared ? t("shared") : t("private")}, `}
        {t("places", { count: placeCount })}
      </Typography>
    </Box>
  );
}
