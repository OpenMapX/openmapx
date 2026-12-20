"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import FormLabel from "@mui/material/FormLabel";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import {
  createDefaultOpeningHoursRule,
  type OsmEditableField,
  type OsmOpeningHoursDocument,
  type OsmOpeningHoursRule,
  parseOsmOpeningHours,
  serializeOsmOpeningHours,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { withPosition } from "./opening-hours/helpers";
import { RuleEditorCard } from "./opening-hours/RuleEditorCard";
import type { OsmContributionEvent, OsmDraft } from "./osmContributionDraft";

interface OpeningHoursControlProps {
  descriptor: Extract<OsmEditableField, { kind: "text" }>;
  draft: OsmDraft;
  disabled: boolean;
  error?: string;
  helperText: string;
  dispatch: (event: OsmContributionEvent) => void;
  removeToggle: React.ReactNode;
}

export function OpeningHoursControl({
  descriptor,
  draft,
  disabled,
  error,
  helperText,
  dispatch,
  removeToggle,
}: OpeningHoursControlProps) {
  const t = useTranslations("osmContributions");
  const operation = draft.operations.openingHours;
  const activeValue = operation?.kind === "set" ? operation.value : (descriptor.currentValue ?? "");

  const [mode, setMode] = useState<"visual" | "raw">("visual");
  const [rawOverride, setRawOverride] = useState<string | null>(null);

  const effectiveString = rawOverride ?? activeValue;
  const parseResult =
    effectiveString.trim() === ""
      ? {
          ok: true as const,
          document: { rules: [createDefaultOpeningHoursRule()] },
          canonical: "Mo-Fr 09:00-17:00",
        }
      : parseOsmOpeningHours(effectiveString);

  function commitDocument(nextDoc: OsmOpeningHoursDocument) {
    setRawOverride(null);
    const serialized = serializeOsmOpeningHours(nextDoc);
    dispatch({
      type: "setText",
      field: "openingHours",
      value: serialized,
    });
  }

  function applyPreset(presetValue: string) {
    setRawOverride(null);
    dispatch({
      type: "setText",
      field: "openingHours",
      value: presetValue,
    });
  }

  function updateRule(index: number, nextRule: OsmOpeningHoursRule) {
    if (!parseResult.ok) return;
    const nextRules = parseResult.document.rules.map((r, i) => (i === index ? nextRule : r));
    commitDocument({ rules: nextRules });
  }

  function removeRule(index: number) {
    if (!parseResult.ok) return;
    const nextRules = parseResult.document.rules.filter((_, i) => i !== index);
    if (nextRules.length === 0) {
      nextRules.push(createDefaultOpeningHoursRule());
    }
    commitDocument({ rules: nextRules });
  }

  function moveRule(index: number, direction: -1 | 1) {
    if (!parseResult.ok) return;
    const target = index + direction;
    const rules = [...parseResult.document.rules];
    const current = rules[index];
    const other = rules[target];
    if (!current || !other) return;
    rules[index] = other;
    rules[target] = current;
    commitDocument({ rules });
  }

  function addRule(rule: OsmOpeningHoursRule) {
    if (!parseResult.ok) return;
    commitDocument({
      rules: [...parseResult.document.rules, rule],
    });
  }

  return (
    <Box>
      <Stack
        direction="row"
        sx={{
          justifyContent: "space-between",
          alignItems: "center",
          mb: 1.5,
          flexWrap: "wrap",
          gap: 1,
        }}
      >
        <FormLabel component="legend" sx={{ fontWeight: 600 }}>
          {descriptor.label}
        </FormLabel>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={mode}
          onChange={(_event, nextMode: "visual" | "raw" | null) => {
            if (nextMode) setMode(nextMode);
          }}
          disabled={disabled}
        >
          <ToggleButton value="visual" sx={{ minHeight: 36, px: 1.5 }}>
            {t("ohModeVisual")}
          </ToggleButton>
          <ToggleButton value="raw" sx={{ minHeight: 36, px: 1.5 }}>
            {t("ohModeRaw")}
          </ToggleButton>
        </ToggleButtonGroup>
      </Stack>

      {mode === "raw" ? (
        <TextField
          fullWidth
          size="small"
          label={t("ohRawInputLabel")}
          value={effectiveString}
          disabled={disabled}
          error={Boolean(error) || (effectiveString.trim() !== "" && !parseResult.ok)}
          helperText={helperText}
          slotProps={{ htmlInput: { maxLength: descriptor.maxCodePoints * 2 } }}
          onChange={(event) => {
            const val = event.target.value;
            setRawOverride(val);
            dispatch({ type: "setText", field: "openingHours", value: val });
          }}
        />
      ) : !parseResult.ok ? (
        <Stack spacing={1.5}>
          <Alert severity="warning">
            <Typography variant="body2">{t("ohParseErrorBanner")}</Typography>
            <Typography
              variant="caption"
              sx={{ display: "block", mt: 0.5, fontFamily: "monospace" }}
            >
              {parseResult.error}
            </Typography>
          </Alert>
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              variant="outlined"
              onClick={() => setMode("raw")}
              disabled={disabled}
              sx={{ minHeight: 40 }}
            >
              {t("ohModeRaw")}
            </Button>
            <Button
              size="small"
              onClick={() => applyPreset("Mo-Fr 09:00-17:00")}
              disabled={disabled}
              sx={{ minHeight: 40 }}
            >
              {t("ohPresetWeekdays9To17")}
            </Button>
          </Stack>
        </Stack>
      ) : (
        <Stack spacing={2}>
          {/* Quick Presets */}
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
            <Chip
              label={t("ohPreset24_7")}
              onClick={() => applyPreset("24/7")}
              disabled={disabled}
              variant={effectiveString.trim() === "24/7" ? "filled" : "outlined"}
              color={effectiveString.trim() === "24/7" ? "primary" : "default"}
              sx={{ minHeight: 32 }}
            />
            <Chip
              label={t("ohPresetWeekdays9To17")}
              onClick={() => applyPreset("Mo-Fr 09:00-17:00")}
              disabled={disabled}
              variant={effectiveString.trim() === "Mo-Fr 09:00-17:00" ? "filled" : "outlined"}
              color={effectiveString.trim() === "Mo-Fr 09:00-17:00" ? "primary" : "default"}
              sx={{ minHeight: 32 }}
            />
            <Chip
              label={t("ohPresetMonSat")}
              onClick={() => applyPreset("Mo-Fr 09:00-18:00; Sa 09:00-14:00")}
              disabled={disabled}
              variant={
                effectiveString.trim() === "Mo-Fr 09:00-18:00; Sa 09:00-14:00"
                  ? "filled"
                  : "outlined"
              }
              color={
                effectiveString.trim() === "Mo-Fr 09:00-18:00; Sa 09:00-14:00"
                  ? "primary"
                  : "default"
              }
              sx={{ minHeight: 32 }}
            />
            <Chip
              label={t("ohPresetDaily")}
              onClick={() => applyPreset("Mo-Su 09:00-22:00")}
              disabled={disabled}
              variant={effectiveString.trim() === "Mo-Su 09:00-22:00" ? "filled" : "outlined"}
              color={effectiveString.trim() === "Mo-Su 09:00-22:00" ? "primary" : "default"}
              sx={{ minHeight: 32 }}
            />
          </Stack>

          {/* Rule Cards */}
          {withPosition(parseResult.document.rules, "rule").map(
            ({ item: rule, position: ruleIndex, slotKey }) => (
              <RuleEditorCard
                key={slotKey}
                rule={rule}
                ruleIndex={ruleIndex}
                totalRules={parseResult.document.rules.length}
                disabled={disabled}
                onChange={(nextRule) => updateRule(ruleIndex, nextRule)}
                onRemove={() => removeRule(ruleIndex)}
                onMoveUp={() => moveRule(ruleIndex, -1)}
                onMoveDown={() => moveRule(ruleIndex, 1)}
              />
            ),
          )}

          {/* Add Rule Actions */}
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
            <Button
              size="small"
              variant="outlined"
              disabled={disabled}
              onClick={() => addRule(createDefaultOpeningHoursRule(";"))}
              sx={{ minHeight: 40 }}
            >
              {t("ohAddRule")}
            </Button>
            <Button
              size="small"
              variant="outlined"
              disabled={disabled}
              onClick={() =>
                addRule({
                  separator: ";",
                  is24_7: false,
                  years: [],
                  months: [],
                  weeks: [],
                  weekdays: [{ kind: "holiday", holiday: "PH" }],
                  times: [],
                  modifier: "off",
                })
              }
              sx={{ minHeight: 40 }}
            >
              {t("ohAddHolidayRule")}
            </Button>
            <Button
              size="small"
              variant="outlined"
              disabled={disabled}
              onClick={() => addRule(createDefaultOpeningHoursRule("||"))}
              sx={{ minHeight: 40 }}
            >
              {t("ohAddFallbackRule")}
            </Button>
          </Stack>

          {/* Live OSM Tag Syntax Preview */}
          <Paper variant="outlined" sx={{ p: 1.5, bgcolor: "action.hover" }}>
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {t("ohLiveSyntaxPreview")}
            </Typography>
            <Typography
              variant="body2"
              data-testid="opening-hours-live-preview"
              sx={{ fontFamily: "monospace", wordBreak: "break-word", mt: 0.25 }}
            >
              {effectiveString.trim() === ""
                ? (descriptor.currentValue ?? t("chooserEmptyValue"))
                : effectiveString}
            </Typography>
            <Typography
              variant="caption"
              sx={{ color: error ? "error.main" : "text.secondary", display: "block", mt: 0.5 }}
            >
              {helperText}
            </Typography>
          </Paper>
        </Stack>
      )}

      {removeToggle}
    </Box>
  );
}
