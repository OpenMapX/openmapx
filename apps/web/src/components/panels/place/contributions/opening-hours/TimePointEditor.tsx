"use client";

import Checkbox from "@mui/material/Checkbox";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { OSM_SOLAR_EVENTS, type OsmSolarEvent, type OsmTimePoint } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ClockTimeField } from "@/components/ui/ClockTimeField";
import { SOLAR_LABEL_KEY } from "./helpers";

interface TimePointEditorProps {
  label: string;
  point: OsmTimePoint;
  allowExtended: boolean;
  disabled: boolean;
  onChange: (next: OsmTimePoint) => void;
}

export function TimePointEditor({
  label,
  point,
  allowExtended,
  disabled,
  onChange,
}: TimePointEditorProps) {
  const t = useTranslations("osmContributions");
  // Only a closing time strictly after 24:00 is on the next day; 24:00 itself ends this one.
  const clockMinutes = point.kind === "clock" ? point.hours * 60 + point.minutes : 0;
  const afterMidnight = allowExtended && clockMinutes > 24 * 60;
  // A span past midnight needs no checkbox: 18:00-02:00 means the same as 18:00-26:00.
  // Times past 24:00 only matter for spans over 24 hours, so the checkbox is offered
  // only to keep such a time from an existing tag editable; new ones go in OSM syntax.
  const showNextDay = afterMidnight;

  return (
    <Stack spacing={1} sx={{ flex: 1, width: "100%" }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}>
        <FormControl size="small" sx={{ minWidth: 135 }}>
          <InputLabel>{label}</InputLabel>
          <Select
            label={label}
            value={point.kind}
            disabled={disabled}
            onChange={(e) => {
              const nextKind = e.target.value as "clock" | "variable";
              if (nextKind === "clock") {
                onChange({ kind: "clock", hours: 9, minutes: 0 });
              } else {
                onChange({ kind: "variable", event: "sunrise" });
              }
            }}
          >
            <MenuItem value="clock">{t("ohPointTypeClock")}</MenuItem>
            <MenuItem value="variable">{t("ohPointTypeSolar")}</MenuItem>
          </Select>
        </FormControl>

        {point.kind === "clock" ? (
          <ClockTimeField
            label={label}
            hours={
              allowExtended ? (afterMidnight ? point.hours - 24 : point.hours) : point.hours % 24
            }
            minutes={point.minutes}
            disabled={disabled}
            endOfDay={allowExtended}
            onChange={(hours, minutes) =>
              onChange({
                kind: "clock",
                // The dial shows the time of day; the next-day checkbox keeps the +24 h.
                // 24:00 is the end of this day, so it clears the checkbox.
                hours: afterMidnight && hours < 24 ? hours + 24 : hours,
                minutes,
              })
            }
          />
        ) : (
          <>
            <FormControl size="small" sx={{ minWidth: 130 }}>
              <InputLabel>{t("ohPointTypeSolar")}</InputLabel>
              <Select
                label={t("ohPointTypeSolar")}
                value={point.event}
                disabled={disabled}
                onChange={(e) =>
                  onChange({
                    ...point,
                    event: e.target.value as OsmSolarEvent,
                  })
                }
              >
                {OSM_SOLAR_EVENTS.map((ev) => (
                  <MenuItem key={ev} value={ev}>
                    {t(SOLAR_LABEL_KEY[ev])}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <TextField
              size="small"
              type="number"
              label={t("ohSolarOffsetMinutes")}
              value={point.offsetMinutes ?? ""}
              disabled={disabled}
              sx={{ maxWidth: 150 }}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const { offsetMinutes: _dropped, ...rest } = point;
                if (!raw || raw === "0") {
                  onChange(rest);
                  return;
                }
                const num = Number.parseInt(raw, 10);
                if (Number.isFinite(num)) {
                  onChange({ ...rest, offsetMinutes: num });
                }
              }}
            />
          </>
        )}
      </Stack>

      {point.kind === "clock" && showNextDay && (
        <FormControlLabel
          control={
            <Checkbox
              size="small"
              checked={afterMidnight}
              disabled={disabled}
              onChange={(e) => {
                const nextHours = e.target.checked
                  ? Math.min(48, point.hours + 24)
                  : Math.max(0, point.hours - 24);
                onChange({
                  kind: "clock",
                  hours: nextHours,
                  minutes: point.minutes,
                });
              }}
            />
          }
          label={<Typography variant="caption">{t("ohNextDayHint")}</Typography>}
        />
      )}
    </Stack>
  );
}
