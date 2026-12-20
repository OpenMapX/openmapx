"use client";

import Button from "@mui/material/Button";
import FormControl from "@mui/material/FormControl";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import {
  OSM_WEEKDAYS,
  type OsmHoliday,
  type OsmWeekday,
  type OsmWeekdaySelectorItem,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { formatNthEntries, parseNthEntriesInput, WEEKDAY_LABEL_KEY } from "./helpers";

interface WeekdayItemEditorProps {
  item: OsmWeekdaySelectorItem;
  disabled: boolean;
  onChange: (next: OsmWeekdaySelectorItem) => void;
  onRemove: () => void;
}

export function WeekdayItemEditor({ item, disabled, onChange, onRemove }: WeekdayItemEditorProps) {
  const t = useTranslations("osmContributions");
  const [nthText, setNthText] = useState<string | null>(null);

  return (
    <Paper variant="outlined" sx={{ p: 1 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}>
        <FormControl size="small" sx={{ minWidth: 120 }}>
          <InputLabel>{t("ohDaysAndHolidays")}</InputLabel>
          <Select
            label={t("ohDaysAndHolidays")}
            value={item.kind}
            disabled={disabled}
            onChange={(e) => {
              const nextKind = e.target.value as "weekday" | "holiday";
              setNthText(null);
              if (nextKind === "holiday") {
                onChange({ kind: "holiday", holiday: "PH" });
              } else {
                onChange({ kind: "weekday", from: "Mo" });
              }
            }}
          >
            <MenuItem value="weekday">{t("ohWeekdayKindWeekday")}</MenuItem>
            <MenuItem value="holiday">{t("ohWeekdayKindHoliday")}</MenuItem>
          </Select>
        </FormControl>

        {item.kind === "holiday" ? (
          <>
            <FormControl size="small" sx={{ minWidth: 150 }}>
              <InputLabel>{t("ohWeekdayKindHoliday")}</InputLabel>
              <Select
                label={t("ohWeekdayKindHoliday")}
                value={item.holiday}
                disabled={disabled}
                onChange={(e) =>
                  onChange({
                    kind: "holiday",
                    holiday: e.target.value as OsmHoliday,
                  })
                }
              >
                <MenuItem value="PH">{t("ohHolidayPH")}</MenuItem>
                <MenuItem value="SH">{t("ohHolidaySH")}</MenuItem>
              </Select>
            </FormControl>

            {item.holiday === "PH" && (
              <TextField
                size="small"
                type="number"
                label={t("ohDayOffset")}
                value={item.dayOffset ?? ""}
                disabled={disabled}
                sx={{ maxWidth: 135 }}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const { dayOffset: _dropped, ...rest } = item;
                  if (!raw || raw === "0") {
                    onChange(rest);
                    return;
                  }
                  const val = Number.parseInt(raw, 10);
                  if (Number.isFinite(val)) {
                    onChange({ ...rest, dayOffset: val });
                  }
                }}
              />
            )}
          </>
        ) : (
          <>
            <FormControl size="small" sx={{ minWidth: 95 }}>
              <InputLabel>{t("ohWeekdayFrom")}</InputLabel>
              <Select
                label={t("ohWeekdayFrom")}
                value={item.from}
                disabled={disabled}
                onChange={(e) => onChange({ ...item, from: e.target.value as OsmWeekday })}
              >
                {OSM_WEEKDAYS.map((w) => (
                  <MenuItem key={w} value={w}>
                    {t(WEEKDAY_LABEL_KEY[w])}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <FormControl size="small" sx={{ minWidth: 130 }}>
              <InputLabel>{t("ohWeekdayTo")}</InputLabel>
              <Select
                label={t("ohWeekdayTo")}
                value={item.to ?? ""}
                disabled={disabled}
                onChange={(e) => {
                  const val = e.target.value as OsmWeekday | "";
                  const { to: _t, nth: _n, dayOffset: _d, ...rest } = item;
                  onChange(val ? { ...rest, to: val } : rest);
                }}
              >
                <MenuItem value="">{t("ohWeekdayNone")}</MenuItem>
                {OSM_WEEKDAYS.map((w) => (
                  <MenuItem key={w} value={w}>
                    {t(WEEKDAY_LABEL_KEY[w])}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            {!item.to && (
              <>
                <TextField
                  size="small"
                  label={t("ohWeekdayNth")}
                  value={nthText ?? formatNthEntries(item.nth)}
                  disabled={disabled}
                  placeholder="1,3,-1"
                  sx={{ maxWidth: 170 }}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setNthText(raw);
                    const parsed = parseNthEntriesInput(raw);
                    const { nth: _dropped, ...rest } = item;
                    onChange(parsed ? { ...rest, nth: parsed } : rest);
                  }}
                  onBlur={() => setNthText(null)}
                />

                <TextField
                  size="small"
                  type="number"
                  label={t("ohDayOffset")}
                  value={item.dayOffset ?? ""}
                  disabled={disabled}
                  sx={{ maxWidth: 135 }}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    const { dayOffset: _dropped, ...rest } = item;
                    if (!raw || raw === "0") {
                      onChange(rest);
                      return;
                    }
                    const val = Number.parseInt(raw, 10);
                    if (Number.isFinite(val)) {
                      onChange({ ...rest, dayOffset: val });
                    }
                  }}
                />
              </>
            )}
          </>
        )}

        <Button
          size="small"
          color="error"
          onClick={onRemove}
          disabled={disabled}
          sx={{ minHeight: 36 }}
        >
          {t("ohRemoveWeekdayItem")}
        </Button>
      </Stack>
    </Paper>
  );
}
