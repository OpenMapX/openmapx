"use client";
import Box from "@mui/material/Box";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { PanelDetailHeader } from "../shared/PanelDetailHeader";

export type BoardTab = "departures" | "arrivals";

/** On small screens the paper scrolls under the header. On desktop only the list scrolls. */
export function TransitBoardHeader({
  title,
  caption,
  tab,
  hasArrivals,
  onBack,
  onTab,
}: {
  title: string;
  caption: string;
  tab: BoardTab;
  hasArrivals: boolean;
  onBack: () => void;
  onTab: (tab: BoardTab) => void;
}) {
  const t = useTranslations("transit");

  return (
    <>
      <Box
        sx={{
          flexShrink: 0,
          position: { xs: "sticky", sm: "static" },
          top: { xs: 0, sm: "auto" },
          bgcolor: "background.paper",
          zIndex: 1,
        }}
      >
        <PanelDetailHeader onBack={onBack}>
          <Box>
            <Typography variant="subtitle2">{title}</Typography>
            <Typography variant="caption" color="textSecondary">
              {caption}
            </Typography>
          </Box>
        </PanelDetailHeader>
      </Box>
      {/* Keep the way back once Arrivals is chosen, even if a refetch empties it. */}
      {(hasArrivals || tab === "arrivals") && (
        <Box sx={{ px: 1.5, pt: 1, pb: 1 }}>
          <ToggleButtonGroup
            value={tab}
            exclusive
            onChange={(_, value) => {
              if (value === "departures" || value === "arrivals") onTab(value);
            }}
            size="small"
            fullWidth
          >
            <ToggleButton value="departures">{t("departures")}</ToggleButton>
            <ToggleButton value="arrivals">{t("arrivals")}</ToggleButton>
          </ToggleButtonGroup>
        </Box>
      )}
    </>
  );
}
