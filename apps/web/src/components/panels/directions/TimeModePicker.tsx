"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { TravelMode } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useId } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { DateTimeField } from "@/components/ui/DateTimeField";
import { BRAND, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import type { TripTime } from "./useTripTimeControl";

export type TimeMode = "now" | "depart" | "arrive";

/** What a time choice is called. German has its own word for setting off on foot. */
export function useTimeModeLabel(travelMode: TravelMode): (mode: TimeMode) => string {
  const t = useTranslations("directions");
  const walking = travelMode === "walking";
  return (mode) => {
    if (mode === "arrive") return t("arriveBy");
    if (mode === "depart") return walking ? t("leaveAt") : t("departAt");
    return walking ? t("leaveNow") : t("departNow");
  };
}

/**
 * The "Depart now / Depart at / Arrive by" tab row + date and time fields, shared by
 * transit and the ground modes. Controlled: the caller owns the `timeMode` + `value`
 * and maps them to its own state (the transit times vs the trip time), so the two
 * flows stay independent.
 */
export function TimeModePicker({
  travelMode,
  timeMode,
  allowArrival = true,
  value,
  onTimeModeChange,
  onClockChange,
}: {
  travelMode: TravelMode;
  timeMode: TimeMode;
  allowArrival?: boolean;
  /** Time of the active depart/arrive selection; null in "now" mode. */
  value: TripTime | null;
  onTimeModeChange: (mode: TimeMode) => void;
  /** Receives the wall clock at the stop the time applies to. */
  onClockChange: (clock: string) => void;
}) {
  const t = useTranslations("directions");
  const zoneHintId = useId();
  const label = useTimeModeLabel(travelMode);
  return (
    <Box sx={{ px: 2, pb: 1.5, display: "flex", flexDirection: "column", gap: 1 }}>
      <Box sx={{ display: "flex", gap: 0.5 }}>
        {(["now", "depart", "arrive"] as const).map((m) => (
          <ClickableRow
            aria-pressed={timeMode === m}
            disabled={!allowArrival && m === "arrive"}
            key={m}
            onClick={() => onTimeModeChange(m)}
            sx={{
              width: "auto",
              "&.Mui-disabled": { opacity: 0.5 },
              px: 1.5,
              py: 0.5,
              borderRadius: RADIUS.field,
              display: "flex",
              alignItems: "center",
              bgcolor: timeMode === m ? BRAND : "action.hover",
              "&:hover": { bgcolor: timeMode === m ? BRAND : "action.selected" },
              transition: transitionFor("background-color"),
            }}
          >
            <Typography
              variant="caption"
              sx={{
                color: timeMode === m ? "primary.contrastText" : "text.primary",
                fontWeight: 500,
              }}
            >
              {label(m)}
            </Typography>
          </ClickableRow>
        ))}
      </Box>
      {timeMode !== "now" && (
        <DateTimeField
          label={label(timeMode)}
          aria-describedby={value?.foreignOffset && zoneHintId}
          value={value?.clock ?? ""}
          onChange={(next) => {
            if (next) onClockChange(next);
          }}
        />
      )}
      {value?.foreignOffset && (
        <Typography id={zoneHintId} variant="caption" sx={{ color: "text.secondary" }}>
          {t("scheduleTimeZone", { zone: value.timeZone, offset: value.foreignOffset })}
        </Typography>
      )}
    </Box>
  );
}
