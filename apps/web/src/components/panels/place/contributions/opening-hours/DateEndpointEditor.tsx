"use client";

import FormControl from "@mui/material/FormControl";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import {
  OSM_MONTHS,
  OSM_WEEKDAYS,
  type OsmDateEndpoint,
  type OsmDateOffset,
  type OsmMonth,
  type OsmNthValue,
  type OsmWeekday,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { VALID_NTH_VALUES, WEEKDAY_LABEL_KEY } from "./helpers";

interface DateEndpointEditorProps {
  endpoint: OsmDateEndpoint;
  offset?: OsmDateOffset;
  disabled: boolean;
  onChange: (nextEndpoint: OsmDateEndpoint, nextOffset?: OsmDateOffset) => void;
}

export function DateEndpointEditor({
  endpoint,
  offset,
  disabled,
  onChange,
}: DateEndpointEditorProps) {
  const t = useTranslations("osmContributions");

  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}>
      <FormControl size="small" sx={{ minWidth: 145 }}>
        <InputLabel>{t("ohDateEndpointKind")}</InputLabel>
        <Select
          label={t("ohDateEndpointKind")}
          value={endpoint.kind}
          disabled={disabled}
          onChange={(e) => {
            const nextKind = e.target.value as OsmDateEndpoint["kind"];
            if (nextKind === "calendar") {
              onChange({ kind: "calendar", month: "Jan", day: 1 }, offset);
            } else if (nextKind === "nthWeekday") {
              onChange({ kind: "nthWeekday", month: "May", weekday: "Su", nth: 1 }, offset);
            } else {
              onChange({ kind: "easter" }, offset);
            }
          }}
        >
          <MenuItem value="calendar">{t("ohDateKindCalendar")}</MenuItem>
          <MenuItem value="nthWeekday">{t("ohDateKindNthWeekday")}</MenuItem>
          <MenuItem value="easter">{t("ohDateKindEaster")}</MenuItem>
        </Select>
      </FormControl>

      <TextField
        size="small"
        type="number"
        label={t("ohDateYearOptional")}
        value={endpoint.year ?? ""}
        disabled={disabled}
        sx={{ maxWidth: 115 }}
        onChange={(e) => {
          const raw = e.target.value.trim();
          const { year: _dropped, ...rest } = endpoint;
          if (!raw) {
            onChange(rest as OsmDateEndpoint, offset);
            return;
          }
          const val = Number.parseInt(raw, 10);
          if (Number.isFinite(val) && val > 1900) {
            onChange({ ...rest, year: val } as OsmDateEndpoint, offset);
          }
        }}
      />

      {endpoint.kind !== "easter" && (
        <FormControl size="small" sx={{ minWidth: 95 }}>
          <InputLabel>{t("ohDateMonth")}</InputLabel>
          <Select
            label={t("ohDateMonth")}
            value={endpoint.month}
            disabled={disabled}
            onChange={(e) => onChange({ ...endpoint, month: e.target.value as OsmMonth }, offset)}
          >
            {OSM_MONTHS.map((m) => (
              <MenuItem key={m} value={m}>
                {m}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      )}

      {endpoint.kind === "calendar" && (
        <TextField
          size="small"
          type="number"
          label={t("ohDateDay")}
          value={endpoint.day}
          disabled={disabled}
          sx={{ maxWidth: 95 }}
          onChange={(e) => {
            const val = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(val) && val >= 1 && val <= 31) {
              onChange({ ...endpoint, day: val }, offset);
            }
          }}
        />
      )}

      {endpoint.kind === "nthWeekday" && (
        <>
          <FormControl size="small" sx={{ minWidth: 90 }}>
            <InputLabel>{t("ohWeekdayFrom")}</InputLabel>
            <Select
              label={t("ohWeekdayFrom")}
              value={endpoint.weekday}
              disabled={disabled}
              onChange={(e) =>
                onChange({ ...endpoint, weekday: e.target.value as OsmWeekday }, offset)
              }
            >
              {OSM_WEEKDAYS.map((w) => (
                <MenuItem key={w} value={w}>
                  {t(WEEKDAY_LABEL_KEY[w])}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 85 }}>
            <InputLabel>{t("ohWeekdayNth")}</InputLabel>
            <Select
              label={t("ohWeekdayNth")}
              value={endpoint.nth}
              disabled={disabled}
              onChange={(e) =>
                onChange({ ...endpoint, nth: Number(e.target.value) as OsmNthValue }, offset)
              }
            >
              {VALID_NTH_VALUES.map((n) => (
                <MenuItem key={n} value={n}>
                  {n}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        </>
      )}

      <TextField
        size="small"
        type="number"
        label={t("ohDayOffset")}
        value={offset?.dayOffset ?? ""}
        disabled={disabled}
        sx={{ maxWidth: 130 }}
        onChange={(e) => {
          const raw = e.target.value.trim();
          if (!raw || raw === "0") {
            const nextOffset = offset?.weekdayOffset
              ? { weekdayOffset: offset.weekdayOffset }
              : undefined;
            onChange(endpoint, nextOffset);
            return;
          }
          const num = Number.parseInt(raw, 10);
          if (Number.isFinite(num)) {
            onChange(endpoint, { ...offset, dayOffset: num });
          }
        }}
      />
    </Stack>
  );
}
