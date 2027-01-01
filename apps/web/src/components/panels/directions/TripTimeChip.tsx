"use client";

import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ScheduleIcon from "@mui/icons-material/Schedule";
import Typography from "@mui/material/Typography";
import type { TravelMode } from "@openmapx/core";
import { useLocale } from "next-intl";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { BRAND, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { otherDayText } from "@/lib/transitTime";
import { type TimeMode, useTimeModeLabel } from "./TimeModePicker";
import type { TripTime } from "./useTripTimeControl";

interface TripTimeChipProps {
  mode: TimeMode;
  travelMode: TravelMode;
  value: TripTime | null;
  open: boolean;
  onToggle: () => void;
}

/** Leave now / depart at / arrive by, for transit and the ground modes. */
export function TripTimeChip({ mode, travelMode, value, open, onToggle }: TripTimeChipProps) {
  const label = useTimeModeLabel(travelMode);
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  const timed = mode !== "now";
  const timeZone = value?.timeZone;
  const clock = value ? fmt.time(value.at, { timeZone }) : "";
  const day = timed && value ? otherDayText(value.at.getTime(), { locale, timeZone }) : undefined;
  return (
    <ClickableRow
      aria-expanded={open}
      onClick={onToggle}
      sx={{
        width: "auto",
        gap: 0.75,
        px: 1.75,
        py: 0.75,
        borderRadius: RADIUS.card,
        bgcolor: timed ? "primary.soft" : "action.hover",
        "&:hover": { bgcolor: timed ? "primary.soft" : "action.selected" },
        transition: transitionFor("background-color"),
      }}
    >
      <ScheduleIcon fontSize="small" sx={{ color: timed ? BRAND : "text.primary" }} />
      <Typography variant="body2" sx={{ color: timed ? BRAND : "text.primary", fontWeight: 500 }}>
        {timed ? `${label(mode)} ${clock}` : label(mode)}
        {timed && value?.foreignOffset && ` ${value.foreignOffset}`}
        {day && (
          <Typography component="span" variant="caption" sx={{ display: "block" }}>
            {day}
          </Typography>
        )}
      </Typography>
      <ExpandMoreIcon fontSize="small" sx={{ color: timed ? BRAND : "text.primary" }} />
    </ClickableRow>
  );
}
