"use client";

import FormControl from "@mui/material/FormControl";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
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
import { NumberField } from "@/components/ui/NumberField";
import { isYear, VALID_NTH_VALUES, WEEKDAY_LABEL_KEY, wholeNumber } from "./helpers";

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

      <NumberField
        label={t("ohDateYearOptional")}
        value={endpoint.year}
        accepts={isYear}
        disabled={disabled}
        sx={{ maxWidth: 115 }}
        onChange={(year) => {
          const { year: _dropped, ...rest } = endpoint;
          onChange((year === null ? rest : { ...rest, year }) as OsmDateEndpoint, offset);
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
        <NumberField
          label={t("ohDateDay")}
          value={endpoint.day}
          accepts={wholeNumber(1, 31)}
          disabled={disabled}
          sx={{ maxWidth: 95 }}
          onChange={(day) => {
            if (day !== null) onChange({ ...endpoint, day }, offset);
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

      <NumberField
        label={t("ohDayOffset")}
        value={offset?.dayOffset}
        accepts={Number.isInteger}
        disabled={disabled}
        sx={{ maxWidth: 130 }}
        onChange={(dayOffset) => {
          if (dayOffset) {
            onChange(endpoint, { ...offset, dayOffset });
            return;
          }
          onChange(
            endpoint,
            offset?.weekdayOffset ? { weekdayOffset: offset.weekdayOffset } : undefined,
          );
        }}
      />
    </Stack>
  );
}
