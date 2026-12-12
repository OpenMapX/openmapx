"use client";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useSearchBarClearance } from "../searchBarClearance";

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
  const tc = useTranslations("common");
  const t = useTranslations("transit");
  const searchBarClearance = useSearchBarClearance();
  return (
    <>
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          px: 1,
          pb: 1,
          pt: searchBarClearance ?? 1,
          flexShrink: 0,
          position: { xs: "sticky", sm: "static" },
          top: { xs: 0, sm: "auto" },
          bgcolor: "background.paper",
          zIndex: 1,
          borderBottom: "1px solid",
          borderColor: "divider",
        }}
      >
        <IconButton onClick={onBack} size="small" aria-label={tc("back")}>
          <ArrowBackIcon sx={{ fontSize: 20 }} />
        </IconButton>
        <Box>
          <Typography
            variant="subtitle2"
            sx={{
              fontWeight: 600,
            }}
          >
            {title}
          </Typography>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
            }}
          >
            {caption}
          </Typography>
        </Box>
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
            <ToggleButton value="departures" sx={{ textTransform: "none" }}>
              {t("departures")}
            </ToggleButton>
            <ToggleButton value="arrivals" sx={{ textTransform: "none" }}>
              {t("arrivals")}
            </ToggleButton>
          </ToggleButtonGroup>
        </Box>
      )}
    </>
  );
}
