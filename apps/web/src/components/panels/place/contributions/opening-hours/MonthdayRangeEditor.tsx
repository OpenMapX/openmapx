"use client";

import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { OSM_MONTHS, type OsmMonth, type OsmMonthdayRange } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { DateEndpointEditor } from "./DateEndpointEditor";

interface MonthdayRangeEditorProps {
  range: OsmMonthdayRange;
  disabled: boolean;
  onChange: (next: OsmMonthdayRange) => void;
  onRemove: () => void;
}

export function MonthdayRangeEditor({
  range,
  disabled,
  onChange,
  onRemove,
}: MonthdayRangeEditorProps) {
  const t = useTranslations("osmContributions");

  if (range.kind === "months") {
    return (
      <Paper variant="outlined" sx={{ p: 1.5 }}>
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}
        >
          <TextField
            size="small"
            type="number"
            label={t("ohDateYearOptional")}
            value={range.year ?? ""}
            disabled={disabled}
            sx={{ maxWidth: 120 }}
            onChange={(e) => {
              const raw = e.target.value.trim();
              const { year: _dropped, ...rest } = range;
              if (!raw) {
                onChange(rest);
                return;
              }
              const val = Number.parseInt(raw, 10);
              if (Number.isFinite(val) && val > 1900) {
                onChange({ ...rest, year: val });
              }
            }}
          />
          <FormControl size="small" sx={{ minWidth: 110 }}>
            <InputLabel>{t("ohMonthFrom")}</InputLabel>
            <Select
              label={t("ohMonthFrom")}
              value={range.from}
              disabled={disabled}
              onChange={(e) => onChange({ ...range, from: e.target.value as OsmMonth })}
            >
              {OSM_MONTHS.map((m) => (
                <MenuItem key={m} value={m}>
                  {m}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 110 }}>
            <InputLabel>{t("ohMonthTo")}</InputLabel>
            <Select
              label={t("ohMonthTo")}
              value={range.to ?? ""}
              disabled={disabled}
              onChange={(e) => {
                const val = e.target.value as OsmMonth | "";
                const { to: _dropped, ...rest } = range;
                onChange(val ? { ...rest, to: val } : rest);
              }}
            >
              <MenuItem value="">{t("ohWeekdayNone")}</MenuItem>
              {OSM_MONTHS.map((m) => (
                <MenuItem key={m} value={m}>
                  {m}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <Button
            size="small"
            color="error"
            onClick={onRemove}
            disabled={disabled}
            sx={{ minHeight: 36 }}
          >
            {t("ohRemoveMonthdayRange")}
          </Button>
        </Stack>
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Stack spacing={1.5}>
        <DateEndpointEditor
          endpoint={range.from}
          offset={range.fromOffset}
          disabled={disabled}
          onChange={(nextFrom, nextOffset) => {
            const { fromOffset: _dropped, ...rest } = range;
            onChange({
              ...rest,
              from: nextFrom,
              ...(nextOffset ? { fromOffset: nextOffset } : {}),
            });
          }}
        />

        <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", flexWrap: "wrap" }}>
          <FormControlLabel
            control={
              <Checkbox
                size="small"
                checked={Boolean(range.to)}
                disabled={disabled || Boolean(range.openEnd)}
                onChange={(e) => {
                  const { to: _t, toOffset: _to, ...rest } = range;
                  if (e.target.checked) {
                    onChange({
                      ...rest,
                      to: { kind: "calendar", month: "Dec", day: 31 },
                    });
                  } else {
                    onChange(rest);
                  }
                }}
              />
            }
            label={<Typography variant="caption">{t("ohDateHasEnd")}</Typography>}
          />

          <FormControlLabel
            control={
              <Checkbox
                size="small"
                checked={Boolean(range.openEnd)}
                disabled={disabled || Boolean(range.to)}
                onChange={(e) => {
                  const { openEnd: _o, ...rest } = range;
                  onChange(e.target.checked ? { ...rest, openEnd: true } : rest);
                }}
              />
            }
            label={<Typography variant="caption">{t("ohDateOpenEnd")}</Typography>}
          />

          <Button
            size="small"
            color="error"
            onClick={onRemove}
            disabled={disabled}
            sx={{ minHeight: 36 }}
          >
            {t("ohRemoveMonthdayRange")}
          </Button>
        </Stack>

        {range.to && (
          <DateEndpointEditor
            endpoint={range.to}
            offset={range.toOffset}
            disabled={disabled}
            onChange={(nextTo, nextOffset) => {
              const { toOffset: _dropped, ...rest } = range;
              onChange({
                ...rest,
                to: nextTo,
                ...(nextOffset ? { toOffset: nextOffset } : {}),
              });
            }}
          />
        )}
      </Stack>
    </Paper>
  );
}
