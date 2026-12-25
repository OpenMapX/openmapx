"use client";

import Alert from "@mui/material/Alert";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormLabel from "@mui/material/FormLabel";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  type OsmAddressField,
  type OsmContributionContext,
  type OsmContributionLocale,
  type OsmEditableField,
  type OsmEditableFieldName,
  type OsmScalarEditableField,
  useOsmContributionCategories,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useDebouncedValue } from "@/hooks/useTimers";
import { OpeningHoursControl } from "./OpeningHoursControl";
import { type OsmContributionEvent, type OsmDraft, shownText } from "./osmContributionDraft";

const ERROR_KEY = {
  EMPTY: "fieldEmptyError",
  TOO_LONG: "fieldTooLongError",
  FIELD_DISABLED: "fieldDisabledError",
  INVALID_SYNTAX: "fieldInvalidSyntaxError",
} as const;

interface Props {
  context: OsmContributionContext;
  draft: OsmDraft;
  locale: OsmContributionLocale;
  dispatch: (event: OsmContributionEvent) => void;
}

/**
 * Renders a control per selected field, always beside the live OpenStreetMap
 * value. Nothing here constructs a tag: a category selection sends only a
 * preset id, and the server owns every key.
 */
export function OsmContributionForm({ context, draft, locale, dispatch }: Props) {
  const t = useTranslations("osmContributions");

  return (
    <Stack spacing={3}>
      <Stack direction="row" spacing={1} sx={{ overflowX: "auto", pb: 1 }}>
        {draft.selected.map((field) => (
          <Chip
            key={field}
            label={context.fields.find((candidate) => candidate.field === field)?.label ?? field}
            onDelete={() => dispatch({ type: "deselectField", field })}
          />
        ))}
      </Stack>

      {draft.selected.map((field) => {
        const descriptor = context.fields.find((candidate) => candidate.field === field);
        if (!descriptor) return null;
        return (
          <FieldControl
            key={field}
            descriptor={descriptor}
            context={context}
            draft={draft}
            locale={locale}
            dispatch={dispatch}
          />
        );
      })}

      <Alert severity="info" icon={false}>
        <Typography variant="body2">{t("evidenceTitle")}</Typography>
        <Typography
          component="ul"
          variant="body2"
          sx={{ color: "text.secondary", m: 0, pl: 2.5, listStyleType: "disc" }}
        >
          <li>{t("evidenceSurvey")}</li>
          <li>{t("evidenceSignage")}</li>
          <li>{t("evidenceOfficialWebsite")}</li>
        </Typography>
        <Typography variant="body2" sx={{ mt: 1 }}>
          {t("evidenceWarning")}
        </Typography>
      </Alert>
    </Stack>
  );
}

function FieldControl({
  descriptor,
  context,
  draft,
  locale,
  dispatch,
}: {
  descriptor: OsmEditableField;
  context: OsmContributionContext;
  draft: OsmDraft;
  locale: OsmContributionLocale;
  dispatch: (event: OsmContributionEvent) => void;
}) {
  const t = useTranslations("osmContributions");
  const error = draft.errors[descriptor.field as OsmEditableFieldName];
  const helper = error ? t(ERROR_KEY[error]) : undefined;

  if (descriptor.kind === "category") {
    return (
      <CategoryControl
        descriptor={descriptor}
        context={context}
        draft={draft}
        locale={locale}
        dispatch={dispatch}
      />
    );
  }

  if (descriptor.kind === "address") {
    return (
      <FormControl component="fieldset" fullWidth>
        <FormLabel component="legend">{descriptor.label}</FormLabel>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {descriptor.entries.map((entry) => {
            const component = entry.key as OsmAddressField;
            const operation = draft.addressOperations[component];
            const removed = operation?.kind === "remove";
            const entryError = draft.addressErrors[component];
            return (
              <Box key={entry.key}>
                <TextField
                  fullWidth
                  size="small"
                  label={entry.label}
                  value={shownText(draft.addressInputs[component], operation, entry.currentValue)}
                  disabled={removed}
                  error={Boolean(entryError)}
                  onChange={(event) =>
                    dispatch({ type: "setAddressText", component, value: event.target.value })
                  }
                  helperText={
                    entryError
                      ? t(ERROR_KEY[entryError])
                      : `${t("currentValue")}: ${entry.currentValue}`
                  }
                />
                <RemoveToggle
                  removed={removed}
                  hasValue={entry.currentValue !== ""}
                  onRemove={() => dispatch({ type: "removeAddressValue", component })}
                  onUndo={() => dispatch({ type: "undoRemoveAddress", component })}
                />
              </Box>
            );
          })}
        </Stack>
        {helper && (
          <Typography variant="caption" color="error">
            {helper}
          </Typography>
        )}
      </FormControl>
    );
  }

  const field = descriptor.field as OsmScalarEditableField;
  const operation = draft.operations[field];
  const removed = operation?.kind === "remove";

  if (descriptor.kind === "choice") {
    return (
      <FormControl component="fieldset" disabled={removed}>
        <FormLabel component="legend">{descriptor.label}</FormLabel>
        <RadioGroup
          value={operation?.kind === "set" ? operation.value : (descriptor.currentValue ?? "")}
          onChange={(event) => dispatch({ type: "setText", field, value: event.target.value })}
        >
          {descriptor.options.map((option) => (
            <FormControlLabel
              key={option.value}
              value={option.value}
              control={<Radio />}
              label={option.label}
              sx={{ minHeight: 44 }}
            />
          ))}
        </RadioGroup>
        <RemoveToggle
          removed={removed}
          hasValue={descriptor.currentValue !== null}
          onRemove={() => dispatch({ type: "removeValue", field })}
          onUndo={() => dispatch({ type: "undoRemove", field })}
        />
      </FormControl>
    );
  }

  if (descriptor.field === "openingHours") {
    return (
      <OpeningHoursControl
        descriptor={descriptor}
        draft={draft}
        disabled={removed}
        error={error}
        helperText={
          helper ?? `${t("currentValue")}: ${descriptor.currentValue ?? t("chooserEmptyValue")}`
        }
        dispatch={dispatch}
        removeToggle={
          <RemoveToggle
            removed={removed}
            hasValue={descriptor.currentValue !== null}
            onRemove={() => dispatch({ type: "removeValue", field })}
            onUndo={() => dispatch({ type: "undoRemove", field })}
          />
        }
      />
    );
  }

  return (
    <Box>
      <TextField
        fullWidth
        size="small"
        label={descriptor.label}
        value={shownText(draft.inputs[field], operation, descriptor.currentValue)}
        disabled={removed}
        error={Boolean(error)}
        helperText={
          helper ?? `${t("currentValue")}: ${descriptor.currentValue ?? t("chooserEmptyValue")}`
        }
        slotProps={{ htmlInput: { maxLength: descriptor.maxCodePoints * 2 } }}
        onChange={(event) => dispatch({ type: "setText", field, value: event.target.value })}
      />
      <RemoveToggle
        removed={removed}
        hasValue={descriptor.currentValue !== null}
        onRemove={() => dispatch({ type: "removeValue", field })}
        onUndo={() => dispatch({ type: "undoRemove", field })}
      />
    </Box>
  );
}

/**
 * Removal is always a separate, explicit action, and only offered when there
 * is a live value to remove.
 */
function RemoveToggle({
  removed,
  hasValue,
  onRemove,
  onUndo,
}: {
  removed: boolean;
  hasValue: boolean;
  onRemove: () => void;
  onUndo: () => void;
}) {
  const t = useTranslations("osmContributions");
  if (!hasValue) return null;
  if (removed) {
    return (
      <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: "center" }}>
        <Chip color="warning" size="small" label={t("willBeRemoved")} />
        <Button size="small" onClick={onUndo}>
          {t("undoRemove")}
        </Button>
      </Stack>
    );
  }
  return (
    <Box sx={{ mt: 1 }}>
      <Button size="small" color="warning" onClick={onRemove}>
        {t("removeValue")}
      </Button>
      <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
        {t("removeValueHelp")}
      </Typography>
    </Box>
  );
}

function CategoryControl({
  descriptor,
  context,
  draft,
  locale,
  dispatch,
}: {
  descriptor: Extract<OsmEditableField, { kind: "category" }>;
  context: OsmContributionContext;
  draft: OsmDraft;
  locale: OsmContributionLocale;
  dispatch: (event: OsmContributionEvent) => void;
}) {
  const t = useTranslations("osmContributions");
  const [input, setInput] = useState("");
  // Debounced so a bounded server search runs per pause, not per keystroke.
  const query = useDebouncedValue(input, 250);

  const suggestions = useOsmContributionCategories(
    { ref: context.ref, geometry: context.geometry, locale, query },
    true,
  );

  const selected = draft.operations.category;
  const selectedName = selected?.kind === "category" ? selected.name : null;

  return (
    <Box>
      <Autocomplete
        options={suggestions.data ?? []}
        loading={suggestions.isFetching}
        getOptionLabel={(option) => option.name}
        isOptionEqualToValue={(option, value) => option.presetId === value.presetId}
        filterOptions={(options) => options}
        noOptionsText={query.length >= 2 ? t("categoryNoResults") : t("categorySearchHelp")}
        onInputChange={(_event, value) => setInput(value)}
        onChange={(_event, option) => {
          // Only the stable preset id is ever sent; tags come from the server.
          if (option) {
            dispatch({ type: "setCategory", presetId: option.presetId, name: option.name });
          }
        }}
        renderInput={(params) => (
          <TextField
            {...params}
            size="small"
            label={t("categorySearchLabel")}
            helperText={`${t("currentValue")}: ${
              descriptor.currentPresetName ?? t("chooserEmptyValue")
            }`}
          />
        )}
      />
      {selectedName && <Chip sx={{ mt: 1 }} color="primary" size="small" label={selectedName} />}
    </Box>
  );
}
