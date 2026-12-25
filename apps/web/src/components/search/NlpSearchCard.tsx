"use client";

import Box from "@mui/material/Box";
import ListItemButton from "@mui/material/ListItemButton";
import Typography from "@mui/material/Typography";
import type { SearchIntent } from "@openmapx/integration-framework";
import { useTranslations } from "next-intl";
import { AiBadge } from "@/components/ui/AiBadge";
import { BRAND } from "@/integration-api/runtime/theme";

export interface NlpSearchCardProps {
  intent: SearchIntent;
  /** Which language model read the search; undefined when none was involved. */
  aiLabel: string | undefined;
  onActivate: () => void;
}

export function NlpSearchCard({ intent, aiLabel, onActivate }: NlpSearchCardProps) {
  const t = useTranslations("search");
  // A place in the sentence already says where.
  const area = intent.spatial_constraint?.type === "near_place" ? undefined : t("searchInArea");
  const caption = aiLabel ? `${t("aiPoweredSearch")} · ${aiLabel}` : area;

  return (
    <ListItemButton
      onClick={onActivate}
      sx={{
        alignItems: "flex-start",
        gap: 1,
        borderLeft: `3px solid ${BRAND}`,
        bgcolor: "info.soft",
      }}
    >
      <Box sx={{ flex: 1 }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          {aiLabel && <AiBadge />}
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {intent.explanation}
          </Typography>
        </Box>
        {caption && (
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {caption}
          </Typography>
        )}
      </Box>
    </ListItemButton>
  );
}
