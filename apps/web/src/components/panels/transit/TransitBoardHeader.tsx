"use client";
import Box from "@mui/material/Box";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useSearchBarClearance } from "../searchBarClearance";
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
  const searchBarClearance = useSearchBarClearance();

  return (
    <Box
      sx={(theme) => ({
        position: "sticky",
        top: 0,
        bgcolor: "background.paper",
        ...theme.applyStyles("dark", { bgcolor: "background.default" }),
        zIndex: 1,
        // A row reached with the keyboard scrolls clear of this header.
        "& ~ * :focus-visible": { scrollMarginTop: `calc(${searchBarClearance ?? "0px"} + 120px)` },
      })}
    >
      <PanelDetailHeader onBack={onBack}>
        <Box>
          <Typography variant="subtitle2">{title}</Typography>
          <Typography variant="caption" color="textSecondary">
            {caption}
          </Typography>
        </Box>
      </PanelDetailHeader>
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
    </Box>
  );
}
