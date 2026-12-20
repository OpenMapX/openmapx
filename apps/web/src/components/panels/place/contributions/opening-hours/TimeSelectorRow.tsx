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
import type { OsmTimeSelector } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { TimePointEditor } from "./TimePointEditor";

interface TimeSelectorRowProps {
  selector: OsmTimeSelector;
  disabled: boolean;
  onChange: (next: OsmTimeSelector) => void;
  onRemove: () => void;
}

export function TimeSelectorRow({ selector, disabled, onChange, onRemove }: TimeSelectorRowProps) {
  const t = useTranslations("osmContributions");

  const timeKind: "span" | "openEnd" | "point" = selector.to
    ? "span"
    : selector.openEnd
      ? "openEnd"
      : "point";

  function handleTimeKindChange(nextKind: "span" | "openEnd" | "point") {
    if (nextKind === "span") {
      onChange({
        from: selector.from,
        to: selector.to ?? { kind: "clock", hours: 17, minutes: 0 },
      });
    } else if (nextKind === "openEnd") {
      onChange({
        from: selector.from,
        openEnd: true,
      });
    } else {
      onChange({
        from: selector.from,
      });
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Stack spacing={1.5}>
        <Stack
          direction="row"
          spacing={1}
          sx={{
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            rowGap: 1,
          }}
        >
          <FormControl size="small" sx={{ minWidth: 165 }}>
            <InputLabel>{t("ohTimeKindLabel")}</InputLabel>
            <Select
              label={t("ohTimeKindLabel")}
              value={timeKind}
              disabled={disabled}
              onChange={(e) => handleTimeKindChange(e.target.value as "span" | "openEnd" | "point")}
            >
              <MenuItem value="span">{t("ohTimeKindSpan")}</MenuItem>
              <MenuItem value="openEnd">{t("ohTimeKindOpenEnd")}</MenuItem>
              <MenuItem value="point">{t("ohTimeKindPoint")}</MenuItem>
            </Select>
          </FormControl>

          <Button
            size="small"
            color="error"
            onClick={onRemove}
            disabled={disabled}
            sx={{ minHeight: 36 }}
          >
            {t("ohRemoveTimeSpan")}
          </Button>
        </Stack>

        <Stack
          direction={
            selector.from.kind === "variable" || selector.to?.kind === "variable"
              ? "column"
              : { xs: "column", sm: "row" }
          }
          spacing={1.5}
          sx={{ alignItems: "flex-start" }}
        >
          <TimePointEditor
            label={t("ohStartTime")}
            point={selector.from}
            allowExtended={false}
            disabled={disabled}
            onChange={(nextFrom) => onChange({ ...selector, from: nextFrom })}
          />

          {selector.to && (
            <TimePointEditor
              label={t("ohEndTime")}
              point={selector.to}
              allowExtended={true}
              disabled={disabled}
              onChange={(nextTo) => onChange({ ...selector, to: nextTo })}
            />
          )}
        </Stack>

        {selector.to && (
          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={1.5}
            sx={{ alignItems: { sm: "center" } }}
          >
            <FormControlLabel
              control={
                <Checkbox
                  size="small"
                  checked={Boolean(selector.openEnd)}
                  disabled={disabled}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    const { openEnd: _o, intervalMinutes: _i, ...rest } = selector;
                    onChange(checked ? { ...rest, openEnd: true } : rest);
                  }}
                />
              }
              label={<Typography variant="caption">{t("ohOpenEndPlus")}</Typography>}
            />

            {!selector.openEnd && (
              <TextField
                size="small"
                type="number"
                label={t("ohIntervalMinutes")}
                value={selector.intervalMinutes ?? ""}
                disabled={disabled}
                sx={{ maxWidth: 180 }}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const { intervalMinutes: _dropped, ...rest } = selector;
                  if (!raw) {
                    onChange(rest);
                    return;
                  }
                  const num = Number.parseInt(raw, 10);
                  if (Number.isFinite(num) && num >= 1) {
                    onChange({ ...rest, intervalMinutes: num });
                  }
                }}
              />
            )}
          </Stack>
        )}
      </Stack>
    </Paper>
  );
}
