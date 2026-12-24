"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { PanelDetailHeader } from "../shared/PanelDetailHeader";

export function DirectionsDetailHeader({
  originLabel,
  destinationLabel,
  viaLabels = [],
  onBack,
}: {
  originLabel: string;
  destinationLabel: string;
  viaLabels?: string[];
  onBack: () => void;
}) {
  const t = useTranslations("directions");

  const intermediateLabels = viaLabels.filter(Boolean);
  const via =
    intermediateLabels.length > 0 ? t("via", { stops: intermediateLabels.join(", ") }) : null;

  return (
    <PanelDetailHeader onBack={onBack}>
      <Box>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("from")}{" "}
          <Box component="span" sx={{ fontWeight: 600, color: "text.primary" }}>
            {originLabel || t("origin")}
          </Box>
        </Typography>
        <br />
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("to")}{" "}
          <Box component="span" sx={{ fontWeight: 600, color: "text.primary" }}>
            {destinationLabel || t("destination")}
          </Box>
        </Typography>
        {via && (
          <>
            <br />
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {via}
            </Typography>
          </>
        )}
      </Box>
    </PanelDetailHeader>
  );
}
