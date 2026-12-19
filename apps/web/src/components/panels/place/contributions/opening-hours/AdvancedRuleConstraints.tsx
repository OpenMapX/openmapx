"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Divider from "@mui/material/Divider";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type {
  OsmMonthdayRange,
  OsmOpeningHoursRule,
  OsmWeekdaySelectorItem,
  OsmWeekRange,
  OsmYearRange,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { withPosition } from "./helpers";
import { MonthdayRangeEditor } from "./MonthdayRangeEditor";
import { WeekdayItemEditor } from "./WeekdayItemEditor";

interface AdvancedRuleConstraintsProps {
  rule: OsmOpeningHoursRule;
  disabled: boolean;
  onChange: (next: OsmOpeningHoursRule) => void;
}

export function AdvancedRuleConstraints({
  rule,
  disabled,
  onChange,
}: AdvancedRuleConstraintsProps) {
  const t = useTranslations("osmContributions");

  function updateYear(idx: number, nextYr: OsmYearRange) {
    onChange({
      ...rule,
      years: rule.years.map((y, i) => (i === idx ? nextYr : y)),
    });
  }

  function removeYear(idx: number) {
    onChange({
      ...rule,
      years: rule.years.filter((_, i) => i !== idx),
    });
  }

  function addYear() {
    onChange({
      ...rule,
      years: [...rule.years, { from: 2025 }],
    });
  }

  function updateMonthday(idx: number, nextMd: OsmMonthdayRange) {
    onChange({
      ...rule,
      months: rule.months.map((m, i) => (i === idx ? nextMd : m)),
    });
  }

  function removeMonthday(idx: number) {
    onChange({
      ...rule,
      months: rule.months.filter((_, i) => i !== idx),
    });
  }

  function addMonthRange() {
    onChange({
      ...rule,
      months: [...rule.months, { kind: "months", from: "Apr", to: "Oct" }],
    });
  }

  function addDateRange() {
    onChange({
      ...rule,
      months: [
        ...rule.months,
        {
          kind: "dates",
          from: { kind: "calendar", month: "Dec", day: 24 },
          to: { kind: "calendar", month: "Dec", day: 31 },
        },
      ],
    });
  }

  function updateWeek(idx: number, nextWk: OsmWeekRange) {
    onChange({
      ...rule,
      weeks: rule.weeks.map((w, i) => (i === idx ? nextWk : w)),
    });
  }

  function removeWeek(idx: number) {
    onChange({
      ...rule,
      weeks: rule.weeks.filter((_, i) => i !== idx),
    });
  }

  function addWeek() {
    onChange({
      ...rule,
      weeks: [...rule.weeks, { from: 1, to: 53, step: 2 }],
    });
  }

  function updateWeekdayItem(idx: number, nextItem: OsmWeekdaySelectorItem) {
    onChange({
      ...rule,
      weekdays: rule.weekdays.map((item, i) => (i === idx ? nextItem : item)),
    });
  }

  function removeWeekdayItem(idx: number) {
    onChange({
      ...rule,
      weekdays: rule.weekdays.filter((_, i) => i !== idx),
    });
  }

  function addWeekdayItem() {
    onChange({
      ...rule,
      weekdays: [
        ...rule.weekdays,
        {
          kind: "weekday",
          from: "Mo",
          nth: [{ from: 1 }],
        },
      ],
    });
  }

  return (
    <Stack spacing={2.5}>
      {/* Range Prefix Comment */}
      <TextField
        fullWidth
        size="small"
        label={t("ohRangeCommentLabel")}
        value={rule.rangeComment ?? ""}
        disabled={disabled}
        onChange={(e) => {
          const val = e.target.value;
          const { rangeComment: _dropped, ...rest } = rule;
          onChange(val !== "" ? { ...rest, rangeComment: val } : rest);
        }}
      />

      {/* Year Constraints */}
      <Box>
        <Stack
          direction="row"
          sx={{ justifyContent: "space-between", alignItems: "center", mb: 1 }}
        >
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("ohYearsTitle")}
          </Typography>
          <Button size="small" onClick={addYear} disabled={disabled} sx={{ minHeight: 36 }}>
            + {t("ohAddYearRange")}
          </Button>
        </Stack>

        <Stack spacing={1}>
          {withPosition(rule.years, "year").map(({ item: yr, position: yrIdx, slotKey }) => (
            <Stack
              key={slotKey}
              direction="row"
              spacing={1}
              sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}
            >
              <TextField
                size="small"
                type="number"
                label={t("ohYearFrom")}
                value={yr.from}
                disabled={disabled}
                sx={{ maxWidth: 110 }}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val) && val > 1900) {
                    updateYear(yrIdx, { ...yr, from: val });
                  }
                }}
              />
              <TextField
                size="small"
                type="number"
                label={t("ohYearTo")}
                value={yr.to ?? ""}
                disabled={disabled || Boolean(yr.openEnd)}
                sx={{ maxWidth: 110 }}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const { to: _dropped, ...rest } = yr;
                  if (!raw) {
                    updateYear(yrIdx, rest);
                    return;
                  }
                  const val = Number.parseInt(raw, 10);
                  if (Number.isFinite(val) && val >= yr.from) {
                    updateYear(yrIdx, { ...rest, to: val });
                  }
                }}
              />
              <TextField
                size="small"
                type="number"
                label={t("ohYearStep")}
                value={yr.step ?? ""}
                disabled={disabled || Boolean(yr.openEnd)}
                sx={{ maxWidth: 100 }}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const { step: _dropped, ...rest } = yr;
                  if (!raw) {
                    updateYear(yrIdx, rest);
                    return;
                  }
                  const val = Number.parseInt(raw, 10);
                  if (Number.isFinite(val) && val >= 1) {
                    updateYear(yrIdx, { ...rest, step: val });
                  }
                }}
              />
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={Boolean(yr.openEnd)}
                    disabled={disabled || yr.to !== undefined}
                    onChange={(e) => {
                      const { openEnd: _dropped, ...rest } = yr;
                      updateYear(yrIdx, e.target.checked ? { ...rest, openEnd: true } : rest);
                    }}
                  />
                }
                label={<Typography variant="caption">{t("ohYearOpenEnd")}</Typography>}
              />
              <Button
                size="small"
                color="error"
                onClick={() => removeYear(yrIdx)}
                disabled={disabled}
                sx={{ minHeight: 36 }}
              >
                {t("ohRemoveYearRange")}
              </Button>
            </Stack>
          ))}
        </Stack>
      </Box>

      <Divider />

      {/* Month & Date Ranges */}
      <Box>
        <Stack
          direction="row"
          sx={{
            justifyContent: "space-between",
            alignItems: "center",
            mb: 1,
            flexWrap: "wrap",
            gap: 1,
          }}
        >
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("ohMonthsTitle")}
          </Typography>
          <Stack direction="row" spacing={1}>
            <Button size="small" onClick={addMonthRange} disabled={disabled} sx={{ minHeight: 36 }}>
              + {t("ohAddMonthRange")}
            </Button>
            <Button size="small" onClick={addDateRange} disabled={disabled} sx={{ minHeight: 36 }}>
              + {t("ohAddDateRange")}
            </Button>
          </Stack>
        </Stack>

        <Stack spacing={1.5}>
          {withPosition(rule.months, "month").map(({ item: md, position: mdIdx, slotKey }) => (
            <MonthdayRangeEditor
              key={slotKey}
              range={md}
              disabled={disabled}
              onChange={(nextMd) => updateMonthday(mdIdx, nextMd)}
              onRemove={() => removeMonthday(mdIdx)}
            />
          ))}
        </Stack>
      </Box>

      <Divider />

      {/* ISO Week Ranges */}
      <Box>
        <Stack
          direction="row"
          sx={{ justifyContent: "space-between", alignItems: "center", mb: 1 }}
        >
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("ohWeeksTitle")}
          </Typography>
          <Button size="small" onClick={addWeek} disabled={disabled} sx={{ minHeight: 36 }}>
            + {t("ohAddWeekRange")}
          </Button>
        </Stack>

        <Stack spacing={1}>
          {withPosition(rule.weeks, "week").map(({ item: wk, position: wkIdx, slotKey }) => (
            <Stack
              key={slotKey}
              direction="row"
              spacing={1}
              sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 1 }}
            >
              <TextField
                size="small"
                type="number"
                label={t("ohWeekFrom")}
                value={wk.from}
                disabled={disabled}
                sx={{ maxWidth: 100 }}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  if (Number.isFinite(val) && val >= 1 && val <= 53) {
                    updateWeek(wkIdx, { ...wk, from: val });
                  }
                }}
              />
              <TextField
                size="small"
                type="number"
                label={t("ohWeekTo")}
                value={wk.to ?? ""}
                disabled={disabled}
                sx={{ maxWidth: 100 }}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const { to: _t, step: _s, ...rest } = wk;
                  if (!raw) {
                    updateWeek(wkIdx, rest);
                    return;
                  }
                  const val = Number.parseInt(raw, 10);
                  if (Number.isFinite(val) && val >= 1 && val <= 53) {
                    updateWeek(wkIdx, { ...wk, to: val });
                  }
                }}
              />
              <TextField
                size="small"
                type="number"
                label={t("ohWeekStep")}
                value={wk.step ?? ""}
                disabled={disabled || wk.to === undefined}
                sx={{ maxWidth: 100 }}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  const { step: _dropped, ...rest } = wk;
                  if (!raw) {
                    updateWeek(wkIdx, rest);
                    return;
                  }
                  const val = Number.parseInt(raw, 10);
                  if (Number.isFinite(val) && val >= 1) {
                    updateWeek(wkIdx, { ...rest, step: val });
                  }
                }}
              />
              <Button
                size="small"
                color="error"
                onClick={() => removeWeek(wkIdx)}
                disabled={disabled}
                sx={{ minHeight: 36 }}
              >
                {t("ohRemoveWeekRange")}
              </Button>
            </Stack>
          ))}
        </Stack>
      </Box>

      <Divider />

      {/* Explicit Weekday / Holiday Constraints (Nth occurrences & day offsets) */}
      <Box>
        <Stack
          direction="row"
          sx={{ justifyContent: "space-between", alignItems: "center", mb: 1 }}
        >
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("ohDaysAndHolidays")}
          </Typography>
          <Button size="small" onClick={addWeekdayItem} disabled={disabled} sx={{ minHeight: 36 }}>
            + {t("ohAddWeekdayItem")}
          </Button>
        </Stack>

        <Stack spacing={1}>
          {withPosition(rule.weekdays, "wday").map(({ item, position: itemIdx, slotKey }) => (
            <WeekdayItemEditor
              key={slotKey}
              item={item}
              disabled={disabled}
              onChange={(nextItem) => updateWeekdayItem(itemIdx, nextItem)}
              onRemove={() => removeWeekdayItem(itemIdx)}
            />
          ))}
        </Stack>
      </Box>
    </Stack>
  );
}
