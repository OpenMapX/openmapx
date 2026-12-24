"use client";

import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ScheduleIcon from "@mui/icons-material/Schedule";
import Typography from "@mui/material/Typography";
import { useLocale, useTranslations } from "next-intl";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { BRAND, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { otherDayText } from "@/lib/transitTime";
import type { TimeMode } from "./TimeModePicker";

interface TripTimeChipProps {
  mode: TimeMode;
  value: Date | null;
  open: boolean;
  onToggle: () => void;
}

/** Leave now / depart at / arrive by, for transit and timed driving. */
export function TripTimeChip({ mode, value, open, onToggle }: TripTimeChipProps) {
  const t = useTranslations("directions");
  const locale = useLocale();
  const fmt = useDateTimeFormat();
  const timed = mode !== "now";
  const clock = value ? fmt.time(value) : "";
  const day = timed && value ? otherDayText(value.getTime(), { locale }) : undefined;
  const label =
    mode === "now"
      ? t("departNow")
      : `${mode === "depart" ? t("departAt") : t("arriveBy")} ${clock}`;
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
        {label}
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
