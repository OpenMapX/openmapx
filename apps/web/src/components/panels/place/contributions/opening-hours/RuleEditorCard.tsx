"use client";

import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  buildSimpleWeekdaySelectors,
  extractSimpleWeekdaySelection,
  OSM_WEEKDAYS,
  type OsmHoliday,
  type OsmOpeningHoursRule,
  type OsmRuleModifier,
  type OsmRuleSeparator,
  type OsmTimeSelector,
  type OsmWeekday,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AdvancedRuleConstraints } from "./AdvancedRuleConstraints";
import { WEEKDAY_LABEL_KEY, withPosition } from "./helpers";
import { TimeSelectorRow } from "./TimeSelectorRow";

interface RuleEditorCardProps {
  rule: OsmOpeningHoursRule;
  ruleIndex: number;
  totalRules: number;
  disabled: boolean;
  onChange: (next: OsmOpeningHoursRule) => void;
  onRemove: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
}

export function RuleEditorCard({
  rule,
  ruleIndex,
  totalRules,
  disabled,
  onChange,
  onRemove,
  onMoveUp,
  onMoveDown,
}: RuleEditorCardProps) {
  const t = useTranslations("osmContributions");
  const simpleSelection = extractSimpleWeekdaySelection(rule.weekdays);

  const hasAdvancedContent =
    rule.years.length > 0 ||
    rule.months.length > 0 ||
    rule.weeks.length > 0 ||
    rule.rangeComment !== undefined ||
    simpleSelection === null;

  const [advancedExpanded, setAdvancedExpanded] = useState(hasAdvancedContent);

  function toggleWeekday(day: OsmWeekday) {
    const base = simpleSelection ?? {
      weekdays: [],
      includePH: false,
      includeSH: false,
      shAndMode: false,
    };
    const exists = base.weekdays.includes(day);
    const nextWeekdays = exists ? base.weekdays.filter((d) => d !== day) : [...base.weekdays, day];

    onChange({
      ...rule,
      weekdays: buildSimpleWeekdaySelectors({
        ...base,
        weekdays: nextWeekdays,
      }),
    });
  }

  function toggleHoliday(holiday: OsmHoliday) {
    const base = simpleSelection ?? {
      weekdays: [],
      includePH: false,
      includeSH: false,
      shAndMode: false,
    };
    const nextSelection =
      holiday === "PH"
        ? { ...base, includePH: !base.includePH }
        : { ...base, includeSH: !base.includeSH };

    onChange({
      ...rule,
      weekdays: buildSimpleWeekdaySelectors(nextSelection),
    });
  }

  function toggleShAndMode(checked: boolean) {
    if (!simpleSelection) return;
    onChange({
      ...rule,
      weekdays: buildSimpleWeekdaySelectors({
        ...simpleSelection,
        shAndMode: checked,
      }),
    });
  }

  function updateTimeSelector(idx: number, nextTs: OsmTimeSelector) {
    const nextTimes = rule.times.map((ts, i) => (i === idx ? nextTs : ts));
    onChange({ ...rule, times: nextTimes });
  }

  function removeTimeSelector(idx: number) {
    const nextTimes = rule.times.filter((_, i) => i !== idx);
    onChange({ ...rule, times: nextTimes });
  }

  function addTimeSelector() {
    onChange({
      ...rule,
      times: [
        ...rule.times,
        {
          from: { kind: "clock", hours: 9, minutes: 0 },
          to: { kind: "clock", hours: 17, minutes: 0 },
        },
      ],
    });
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={2}>
        {/* Rule Header */}
        <Stack
          direction="row"
          sx={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 1 }}
        >
          <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", flexWrap: "wrap" }}>
            <Typography variant="subtitle2">
              {t("ohRuleLabel", { index: ruleIndex + 1 })}
            </Typography>
            {ruleIndex > 0 && (
              <FormControl size="small" sx={{ minWidth: 180 }}>
                <InputLabel id={`oh-sep-label-${ruleIndex}`}>{t("ohSeparatorLabel")}</InputLabel>
                <Select
                  labelId={`oh-sep-label-${ruleIndex}`}
                  label={t("ohSeparatorLabel")}
                  value={rule.separator}
                  disabled={disabled}
                  onChange={(e) =>
                    onChange({
                      ...rule,
                      separator: e.target.value as OsmRuleSeparator,
                    })
                  }
                >
                  <MenuItem value=";">{t("ohSeparatorNormal")}</MenuItem>
                  <MenuItem value=",">{t("ohSeparatorAdditional")}</MenuItem>
                  <MenuItem value="||">{t("ohSeparatorFallback")}</MenuItem>
                </Select>
              </FormControl>
            )}
          </Stack>

          <Stack direction="row" spacing={0.5}>
            {totalRules > 1 && ruleIndex > 0 && (
              <Button size="small" onClick={onMoveUp} disabled={disabled} sx={{ minHeight: 36 }}>
                ↑
              </Button>
            )}
            {totalRules > 1 && ruleIndex < totalRules - 1 && (
              <Button size="small" onClick={onMoveDown} disabled={disabled} sx={{ minHeight: 36 }}>
                ↓
              </Button>
            )}
            {totalRules > 1 && (
              <Button
                size="small"
                color="error"
                onClick={onRemove}
                disabled={disabled}
                sx={{ minHeight: 36 }}
              >
                {t("ohRemoveRule")}
              </Button>
            )}
          </Stack>
        </Stack>

        {/* 24/7 Switch */}
        <FormControlLabel
          control={
            <Switch
              checked={rule.is24_7}
              disabled={disabled}
              onChange={(event) =>
                onChange({
                  ...rule,
                  is24_7: event.target.checked,
                })
              }
            />
          }
          label={t("ohAlwaysOpen24_7")}
        />

        {!rule.is24_7 && (
          <>
            {/* Days & Holidays Section */}
            <Box>
              <Typography
                variant="caption"
                sx={{ color: "text.secondary", display: "block", mb: 1 }}
              >
                {t("ohDaysAndHolidays")}
              </Typography>

              {simpleSelection !== null && (
                <Stack spacing={1}>
                  <Stack direction="row" spacing={0.75} sx={{ flexWrap: "wrap", rowGap: 0.75 }}>
                    {OSM_WEEKDAYS.map((day) => {
                      const active = simpleSelection.weekdays.includes(day);
                      return (
                        <Chip
                          key={day}
                          label={t(WEEKDAY_LABEL_KEY[day])}
                          color={active ? "primary" : "default"}
                          variant={active ? "filled" : "outlined"}
                          disabled={disabled}
                          aria-pressed={active}
                          onClick={() => toggleWeekday(day)}
                          sx={{ minHeight: 36 }}
                        />
                      );
                    })}
                  </Stack>

                  <Stack
                    direction="row"
                    spacing={1}
                    sx={{ flexWrap: "wrap", rowGap: 0.75, alignItems: "center" }}
                  >
                    <Chip
                      label={t("ohHolidayPH")}
                      color={simpleSelection.includePH ? "primary" : "default"}
                      variant={simpleSelection.includePH ? "filled" : "outlined"}
                      disabled={disabled}
                      aria-pressed={simpleSelection.includePH}
                      onClick={() => toggleHoliday("PH")}
                      sx={{ minHeight: 32 }}
                    />
                    <Chip
                      label={t("ohHolidaySH")}
                      color={simpleSelection.includeSH ? "primary" : "default"}
                      variant={simpleSelection.includeSH ? "filled" : "outlined"}
                      disabled={disabled}
                      aria-pressed={simpleSelection.includeSH}
                      onClick={() => toggleHoliday("SH")}
                      sx={{ minHeight: 32 }}
                    />
                    {simpleSelection.includeSH && simpleSelection.weekdays.length > 0 && (
                      <FormControlLabel
                        control={
                          <Checkbox
                            size="small"
                            checked={simpleSelection.shAndMode}
                            disabled={disabled}
                            onChange={(e) => toggleShAndMode(e.target.checked)}
                          />
                        }
                        label={<Typography variant="caption">{t("ohHolidayShAndMode")}</Typography>}
                      />
                    )}
                  </Stack>
                </Stack>
              )}
            </Box>

            <Divider />

            {/* Time Spans Section */}
            <Box>
              <Stack
                direction="row"
                sx={{ justifyContent: "space-between", alignItems: "center", mb: 1 }}
              >
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {t("ohTimeSpans")}
                </Typography>
                <Button
                  size="small"
                  onClick={addTimeSelector}
                  disabled={disabled}
                  sx={{ minHeight: 36 }}
                >
                  + {t("ohAddTimeSpan")}
                </Button>
              </Stack>

              {rule.times.length === 0 ? (
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("ohAllDay")}
                </Typography>
              ) : (
                <Stack spacing={1.5}>
                  {withPosition(rule.times, "time").map(
                    ({ item: ts, position: tsIdx, slotKey }) => (
                      <TimeSelectorRow
                        key={slotKey}
                        selector={ts}
                        disabled={disabled}
                        onChange={(nextTs) => updateTimeSelector(tsIdx, nextTs)}
                        onRemove={() => removeTimeSelector(tsIdx)}
                      />
                    ),
                  )}
                </Stack>
              )}
            </Box>

            <Divider />
          </>
        )}

        {/* Rule Modifier & Comment */}
        <Box>
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1 }}>
            {t("ohStateAndComments")}
          </Typography>
          <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
            <FormControl size="small" sx={{ minWidth: 180 }}>
              <InputLabel id={`oh-mod-label-${ruleIndex}`}>{t("ohModifierLabel")}</InputLabel>
              <Select
                labelId={`oh-mod-label-${ruleIndex}`}
                label={t("ohModifierLabel")}
                value={rule.modifier ?? ""}
                disabled={disabled}
                onChange={(e) => {
                  const val = e.target.value as OsmRuleModifier | "";
                  const { modifier: _dropped, ...rest } = rule;
                  onChange(val ? { ...rest, modifier: val } : rest);
                }}
              >
                <MenuItem value="">{t("ohModifierDefault")}</MenuItem>
                <MenuItem value="open">{t("ohModifierOpen")}</MenuItem>
                <MenuItem value="closed">{t("ohModifierClosed")}</MenuItem>
                <MenuItem value="off">{t("ohModifierOff")}</MenuItem>
                <MenuItem value="unknown">{t("ohModifierUnknown")}</MenuItem>
              </Select>
            </FormControl>

            <TextField
              fullWidth
              size="small"
              label={t("ohCommentLabel")}
              value={rule.comment ?? ""}
              disabled={disabled}
              onChange={(e) => {
                const val = e.target.value;
                const { comment: _dropped, ...rest } = rule;
                onChange(val !== "" ? { ...rest, comment: val } : rest);
              }}
            />
          </Stack>
        </Box>

        {/* Advanced Date, Month, Week, Year & Complex Weekday Constraints */}
        {!rule.is24_7 && (
          <Accordion
            disableGutters
            elevation={0}
            expanded={advancedExpanded}
            onChange={(_e, isExpanded) => setAdvancedExpanded(isExpanded)}
            sx={{
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              "&::before": { display: "none" },
            }}
          >
            <AccordionSummary sx={{ minHeight: 44 }}>
              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                {t("ohAdvancedConstraints")}
              </Typography>
            </AccordionSummary>
            <AccordionDetails>
              <AdvancedRuleConstraints rule={rule} disabled={disabled} onChange={onChange} />
            </AccordionDetails>
          </Accordion>
        )}
      </Stack>
    </Paper>
  );
}
