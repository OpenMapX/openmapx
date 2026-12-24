"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormLabel from "@mui/material/FormLabel";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Typography from "@mui/material/Typography";
import type { LngLat, WaypointSchedule } from "@openmapx/core";
import { timeZoneAt, tzOffsetLabel, zonedWallClockToInstant } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { DateTimeField } from "@/components/ui/DateTimeField";
import Dialog from "@/components/ui/Dialog";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";

/** Matches the wall-clock shape the routing API accepts. */
const WALL_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const MAX_DWELL_MINUTES = 1440;

type ConstraintKind = "none" | "departAfter" | "arriveBy" | "fixedAt";

/**
 * Compact chip text for a constrained waypoint, e.g. `14:00 · 30 min`. Returns
 * null for an unconstrained stop so the row can stay quiet.
 */
export function describeSchedule(
  schedule: WaypointSchedule | undefined,
  formatTime: (wallClock: string) => string,
): string | null {
  if (!schedule) return null;
  const wallClock = schedule.fixedAt ?? schedule.arriveBy ?? schedule.departAfter;
  const minutes = schedule.dwellSeconds ? Math.round(schedule.dwellSeconds / 60) : 0;
  const parts = [
    wallClock ? formatTime(wallClock) : null,
    minutes > 0 ? `${minutes} min` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function kindOf(schedule: WaypointSchedule | undefined): ConstraintKind {
  if (schedule?.fixedAt) return "fixedAt";
  if (schedule?.arriveBy) return "arriveBy";
  if (schedule?.departAfter) return "departAfter";
  return "none";
}

export interface WaypointScheduleDialogProps {
  open: boolean;
  waypointLabel: string;
  coords: LngLat;
  schedule: WaypointSchedule | undefined;
  onSave: (schedule: WaypointSchedule | null) => void;
  onClose: () => void;
}

/**
 * Edits one stop's temporal constraints. Every time is entered and shown in the
 * stop's own zone, which is why the resolved zone is stated rather than left to
 * the reader's own clock.
 */
export function WaypointScheduleDialog({
  open,
  waypointLabel,
  coords,
  schedule,
  onSave,
  onClose,
}: WaypointScheduleDialogProps) {
  const t = useTranslations("directions");
  const [kind, setKind] = useState<ConstraintKind>(() => kindOf(schedule));
  const [wallClock, setWallClock] = useState(
    () => schedule?.fixedAt ?? schedule?.arriveBy ?? schedule?.departAfter ?? "",
  );
  const [dwellMinutes, setDwellMinutes] = useState(() =>
    schedule?.dwellSeconds ? String(Math.round(schedule.dwellSeconds / 60)) : "",
  );
  const [timeError, setTimeError] = useState<string | null>(null);
  const [dwellError, setDwellError] = useState<string | null>(null);

  // Reopening on a different stop must not show the previous stop's values.
  const [prevSync, setPrevSync] = useState({ open, schedule });
  if (prevSync.open !== open || prevSync.schedule !== schedule) {
    setPrevSync({ open, schedule });
    if (open) {
      setKind(kindOf(schedule));
      setWallClock(schedule?.fixedAt ?? schedule?.arriveBy ?? schedule?.departAfter ?? "");
      setDwellMinutes(schedule?.dwellSeconds ? String(Math.round(schedule.dwellSeconds / 60)) : "");
      setTimeError(null);
      setDwellError(null);
    }
  }

  const timeZone = timeZoneAt(coords[1], coords[0]) ?? "UTC";
  const instant = kind === "none" ? null : zonedWallClockToInstant(timeZone, wallClock);
  const offset = instant && tzOffsetLabel(instant, timeZone);
  const zoneHint = offset ? t("scheduleTimeZone", { zone: timeZone, offset }) : timeZone;

  const handleSave = () => {
    const minutes = dwellMinutes.trim() === "" ? 0 : Number(dwellMinutes);
    const dwellValid = Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_DWELL_MINUTES;
    const timeValid = kind === "none" || WALL_CLOCK.test(wallClock);
    setDwellError(dwellValid ? null : t("scheduleInvalidDwell"));
    setTimeError(timeValid ? null : t("scheduleInvalidTime"));
    if (!dwellValid || !timeValid) return;

    if (kind === "none" && minutes === 0) {
      onSave(null);
      onClose();
      return;
    }
    onSave({
      ...(kind !== "none" ? { [kind]: wallClock } : {}),
      ...(minutes > 0 ? { dwellSeconds: minutes * 60 } : {}),
      // Always carried so a link shared across zones keeps its meaning.
      timeZone,
    });
    onClose();
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{waypointLabel || t("scheduleStop")}</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <Box>
          <FormLabel id="schedule-kind-label" sx={{ typography: "body2" }}>
            {t("scheduleStop")}
          </FormLabel>
          <RadioGroup
            aria-labelledby="schedule-kind-label"
            value={kind}
            onChange={(event) => setKind(event.target.value as ConstraintKind)}
          >
            {(["none", "departAfter", "arriveBy", "fixedAt"] as const).map((option) => (
              <FormControlLabel
                key={option}
                value={option}
                control={<Radio size="small" />}
                label={
                  option === "none"
                    ? t("scheduleNone")
                    : option === "departAfter"
                      ? t("scheduleDepartAfter")
                      : option === "arriveBy"
                        ? t("scheduleArriveBy")
                        : t("scheduleFixedAt")
                }
              />
            ))}
          </RadioGroup>
        </Box>

        {kind !== "none" && (
          <Box>
            <DateTimeField
              data-testid="schedule-time-input"
              label={
                kind === "departAfter"
                  ? t("scheduleDepartAfter")
                  : kind === "arriveBy"
                    ? t("scheduleArriveBy")
                    : t("scheduleFixedAt")
              }
              aria-describedby="schedule-zone-hint"
              value={wallClock}
              onChange={setWallClock}
              error={Boolean(timeError)}
            />
            {timeError && (
              <Typography variant="caption" color="error" sx={{ display: "block", mt: 0.5 }}>
                {timeError}
              </Typography>
            )}
          </Box>
        )}

        <Box>
          <FormLabel htmlFor="schedule-dwell" sx={{ typography: "body2" }}>
            {t("scheduleDwell")}
          </FormLabel>
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, mt: 0.5 }}>
            <Box
              component="input"
              id="schedule-dwell"
              type="number"
              min={0}
              max={MAX_DWELL_MINUTES}
              data-testid="schedule-dwell-input"
              aria-label={t("scheduleDwell")}
              aria-describedby="schedule-zone-hint"
              value={dwellMinutes}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
                setDwellMinutes(event.target.value)
              }
              sx={{
                border: "1px solid",
                borderColor: dwellError ? "error.main" : "divider",
                borderRadius: RADIUS.field,
                px: 1.5,
                py: 0.75,
                typography: "body2",
                fontFamily: "inherit",
                color: "text.primary",
                bgcolor: "background.paper",
                outline: "none",
                "&:focus": { borderColor: BRAND },
                width: 96,
              }}
            />
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("scheduleDwellMinutes")}
            </Typography>
          </Box>
          {dwellError && (
            <Typography variant="caption" color="error" sx={{ display: "block", mt: 0.5 }}>
              {dwellError}
            </Typography>
          )}
        </Box>

        <Typography id="schedule-zone-hint" variant="caption" sx={{ color: "text.secondary" }}>
          {zoneHint}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => {
            onSave(null);
            onClose();
          }}
        >
          {t("scheduleClear")}
        </Button>
        <Button onClick={onClose}>{t("scheduleCancel")}</Button>
        <Button onClick={handleSave} variant="contained">
          {t("scheduleSave")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
