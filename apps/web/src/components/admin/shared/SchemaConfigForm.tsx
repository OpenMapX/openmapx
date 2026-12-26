"use client";

import SaveIcon from "@mui/icons-material/Save";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import FormControlLabel from "@mui/material/FormControlLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { ConfigurationOwnership } from "@openmapx/core/api-contracts";
import { OPERATOR_STRING_FORMATS, validOperatorString } from "@openmapx/core/configuration-values";
import { type CredentialSetup, readCredentialSetup } from "@openmapx/integration-framework";
import { useCallback, useId, useMemo, useState } from "react";
import { AdminDisplayError } from "@/lib/admin/adminRequestError";
import { type AdminTranslator, useAdminTranslations } from "@/lib/admin/adminTranslator";
import { useAdminDraft } from "@/lib/admin/useAdminDraft";
import { useAdminErrorText } from "@/lib/admin/useAdminErrorText";
import { CredentialSetupGuide } from "../integrations/CredentialSetupGuide";
import { useConfigSourceLabel } from "./configSourceLabel";
import { ExtensionManagedChip, ExtensionManagedNote, isExtensionManaged } from "./ExtensionManaged";

// The shared, schema-driven config form used by BOTH the integration and the
// service admin tabs. It renders non-secret configSchema fields from a resolved
// (value + source) map, badges each field's source, disables env-overridden
// fields, diffs changed keys, and persists via the caller's async callback(s).
//
// Secret fields (`x-openmapx-secret: true`) are deliberately excluded here —
// they live only on the Credentials tab. Each consumer keeps its own save
// wrapper (integration: PATCH + reload; service: save vs save-and-apply).

export type ConfigFieldSource =
  "default" | "database" | "extension" | "vault" | "config.json" | "env";

const SOURCE_COLOR: Record<
  ConfigFieldSource,
  "default" | "primary" | "secondary" | "success" | "info"
> = {
  default: "default",
  database: "primary",
  extension: "secondary",
  vault: "info",
  "config.json": "secondary",
  env: "success",
};

export interface ResolvedConfigField {
  value: unknown;
  source: ConfigFieldSource;
}

interface SchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  format?: string;
  minimum?: number;
  maximum?: number;
  "x-openmapx-secret"?: boolean;
  readOnly?: boolean;
  "x-openmapx-setup"?: CredentialSetup;
}

export interface SchemaConfigField {
  key: string;
  title: string;
  description?: string;
  type: string;
  enum?: string[];
  format?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  setup?: CredentialSetup;
}

function isStructuredField(field: SchemaConfigField): boolean {
  return field.type === "array" || field.type === "object";
}

function toFormValue(field: SchemaConfigField, value: unknown): unknown {
  if (!isStructuredField(field)) return value;
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

export function buildConfigDiff(
  fields: SchemaConfigField[],
  values: Record<string, unknown>,
  changedKeys: string[],
  t: AdminTranslator<"adminShared">,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {};
  for (const key of changedKeys) {
    const field = fields.find((candidate) => candidate.key === key);
    const value = values[key];
    if (
      field?.format &&
      (OPERATOR_STRING_FORMATS as readonly string[]).includes(field.format) &&
      (typeof value !== "string" || !validOperatorString(value, field.format))
    )
      throw new AdminDisplayError(t("fieldInvalidFormat", { field: field.title }));
    if (field && isStructuredField(field)) {
      try {
        diff[key] = JSON.parse(String(value));
      } catch {
        throw new AdminDisplayError(t("fieldInvalidJson", { field: field.title }));
      }
    } else {
      diff[key] = value;
    }
  }
  return diff;
}

function humanize(key: string): string {
  return key
    .replace(/([A-Z])/g, " $1")
    .replace(/[_-]/g, " ")
    .replace(/^./, (s) => s.toUpperCase())
    .trim();
}

/**
 * The editable fields of a configSchema. Secrets, read-only state, and any
 * `excludeKeys` (e.g. `enabled`, handled by a dedicated toggle) are dropped, so
 * neither a credential nor an internal state marker renders on the Config tab.
 */
export function extractConfigFields(
  schema: Record<string, unknown> | undefined,
  excludeKeys: readonly string[] = [],
): SchemaConfigField[] {
  if (!schema) return [];
  const props = (schema.properties ?? schema) as Record<string, SchemaProperty>;
  const skip = new Set<string>(["type", "properties", ...excludeKeys]);
  return Object.entries(props)
    .filter(([key, def]) => !skip.has(key) && !def?.["x-openmapx-secret"] && def?.readOnly !== true)
    .map(([key, def]) => ({
      key,
      title: def?.title ?? humanize(key),
      description: def?.description,
      type: def?.type ?? "string",
      enum: def?.enum,
      format: def?.format,
      minimum: def?.minimum,
      maximum: def?.maximum,
      default: def?.default,
      setup: readCredentialSetup(def),
    }));
}

export interface SchemaConfigFormProps {
  /** Stable ordinary draft identity, scoped by the root administrator authority. */
  draftId?: string;
  resumeHref?: string;
  /** The manifest `configSchema` object. */
  schema: Record<string, unknown> | undefined;
  /** Resolved per-field values with source annotation. */
  resolvedConfig: Record<string, ResolvedConfigField>;
  /** Keys to omit (e.g. `["enabled"]` when a dedicated toggle owns it). */
  excludeKeys?: readonly string[];
  ownership?: Record<string, ConfigurationOwnership>;
  /** Persist the changed-keys diff. Throw to surface an inline error. */
  onSave: (diff: Record<string, unknown>) => Promise<void>;
  /** Shown when there are no editable (non-secret) fields. */
  emptyMessage?: string;
}

export function SchemaConfigForm({
  draftId,
  resumeHref,
  schema,
  resolvedConfig,
  excludeKeys,
  ownership,
  onSave,
  emptyMessage: emptyMessageProp,
}: SchemaConfigFormProps) {
  const t = useAdminTranslations("adminShared");
  const adminErrorText = useAdminErrorText();
  const sourceLabel = useConfigSourceLabel();
  const emptyMessage = emptyMessageProp ?? t("noEditableConfigurationFieldsCredentials");
  const fields = useMemo(() => extractConfigFields(schema, excludeKeys), [schema, excludeKeys]);

  // Env-overridden fields are dictated by the host, so they are never seeded
  // into the editable form state — only default/db values are.
  const computeInitialValues = useCallback(() => {
    const initial: Record<string, unknown> = {};
    for (const field of fields) {
      const entry = resolvedConfig[field.key];
      if (
        entry?.source !== "env" &&
        entry?.source !== "config.json" &&
        !isExtensionManaged(entry?.source, ownership?.[field.key]) &&
        ownership?.[field.key]?.writable !== false
      ) {
        initial[field.key] = toFormValue(field, entry?.value ?? field.default ?? "");
      }
    }
    return initial;
  }, [fields, resolvedConfig, ownership]);

  const localId = useId();
  const originalValues = useMemo(computeInitialValues, [computeInitialValues]);
  const draft = useAdminDraft({
    id: draftId ?? localId,
    baseline: originalValues,
    resumeLinks: resumeHref
      ? Object.fromEntries(Object.keys(originalValues).map((key) => [key, resumeHref]))
      : undefined,
    editableKeys: Object.keys(originalValues),
    signature: "schema-config-v1",
  });
  const { values } = draft;
  const setValues = (next: Parameters<typeof draft.setValues>[0]) => {
    setSaved(false);
    draft.setValues(next);
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const changedKeys = draft.dirtyKeys.filter((key) => Object.hasOwn(originalValues, key));

  async function save() {
    if (saving || draft.conflicts.length > 0) return;
    setError(null);
    setSaved(false);
    setSaving(true);
    const submitted = Object.fromEntries(changedKeys.map((key) => [key, values[key]]));
    try {
      await onSave(buildConfigDiff(fields, values, changedKeys, t));
      draft.acknowledge(submitted);
      setSaved(true);
    } catch (err) {
      setError(adminErrorText(err, t("saveFailed")));
    } finally {
      setSaving(false);
    }
  }

  if (fields.length === 0) {
    return (
      <Alert severity="info" variant="outlined">
        {emptyMessage}
      </Alert>
    );
  }

  return (
    <Stack sx={{ gap: 2.5 }}>
      {draft.conflicts.length > 0 && (
        <Alert
          severity="warning"
          action={
            <Button disabled={saving} onClick={() => draft.keepEdits()}>
              {t("keepMyEdits")}
            </Button>
          }
        >
          {t("savedValuesChangedForConflicts", {
            settingLabels: draft.conflicts
              .map((key) => fields.find((field) => field.key === key)?.title ?? key)
              .join(", "),
          })}
        </Alert>
      )}
      {error && (
        <Alert severity="error" variant="outlined" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      {saved && !draft.dirty && (
        <Alert severity="success" variant="outlined" onClose={() => setSaved(false)}>
          {t("configurationSaved")}
        </Alert>
      )}

      {fields.map((field) => {
        const entry = resolvedConfig[field.key];
        const source: ConfigFieldSource = entry?.source ?? "default";
        const extensionManaged = isExtensionManaged(source, ownership?.[field.key]);
        const isEnvOverridden =
          source === "env" ||
          source === "config.json" ||
          extensionManaged ||
          ownership?.[field.key]?.writable === false;
        const osmGrant =
          source === "env" &&
          ownership?.[field.key]?.reason === "managed_workflow" &&
          ["OVERPASS_URL", "OVERPASS_URLS", "OPENMAPX_OSM_QUERY_ENGINE"].includes(field.key);
        const label = osmGrant ? "platform-service:overpass" : sourceLabel(source);
        const envVar = ownership?.[field.key]?.envVar;
        const displayValue = isEnvOverridden ? toFormValue(field, entry?.value) : values[field.key];
        const titleId = `${localId}-${field.key}`;

        return (
          <Stack key={field.key} sx={{ gap: 0.5 }}>
            <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap" }}>
              <Typography id={titleId} variant="body2" sx={{ fontWeight: 600 }}>
                {field.title}
              </Typography>
              <Tooltip title={t("currentlySourcedFrom", { sourceLabel: label })}>
                <Chip
                  label={label}
                  size="small"
                  color={SOURCE_COLOR[source] ?? "default"}
                  variant="outlined"
                  sx={{ fontFamily: "monospace" }}
                />
              </Tooltip>
              {extensionManaged ? (
                <ExtensionManagedChip />
              ) : (
                isEnvOverridden &&
                !osmGrant && (
                  <Chip
                    label={
                      source === "config.json"
                        ? t("hostFile")
                        : source === "env"
                          ? t("envOverride")
                          : t("hostOwned")
                    }
                    size="small"
                    color="success"
                  />
                )
              )}
            </Stack>
            {field.description && !osmGrant && (
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {field.description}
              </Typography>
            )}
            {extensionManaged && <ExtensionManagedNote />}
            {osmGrant && (
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {t("controlledByOsmGrant")}
              </Typography>
            )}
            {isEnvOverridden && !extensionManaged && !osmGrant && (
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {source === "config.json"
                  ? t("controlledByTheHostConfig")
                  : envVar
                    ? t("controlledByHostVariable", { envVar })
                    : t("controlledByTheHostEnvironment")}
              </Typography>
            )}
            {field.setup && <CredentialSetupGuide setup={field.setup} />}
            {osmGrant ? (
              <Typography
                component="code"
                variant="body2"
                sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}
              >
                {String(displayValue)}
              </Typography>
            ) : field.type === "boolean" ? (
              <FormControlLabel
                control={
                  <Switch
                    size="small"
                    checked={
                      typeof displayValue === "string"
                        ? ["true", "1"].includes(displayValue.toLowerCase())
                        : Boolean(displayValue)
                    }
                    onChange={(e) =>
                      setValues((prev) => ({ ...prev, [field.key]: e.target.checked }))
                    }
                    disabled={isEnvOverridden || saving}
                    slotProps={{ input: { "aria-labelledby": titleId } }}
                  />
                }
                label={
                  <Typography
                    variant="body2"
                    sx={{ color: isEnvOverridden ? "text.disabled" : undefined }}
                  >
                    {String(displayValue ?? false)}
                  </Typography>
                }
              />
            ) : isStructuredField(field) ? (
              <TextField
                size="small"
                value={String(displayValue ?? "")}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                disabled={isEnvOverridden || saving}
                multiline
                minRows={6}
                maxRows={24}
                spellCheck={false}
                helperText={t("json")}
                slotProps={{ htmlInput: { "aria-labelledby": titleId } }}
                sx={{
                  maxWidth: 760,
                  "& textarea": { fontFamily: "monospace", typography: "body2" },
                }}
              />
            ) : field.enum ? (
              <Select
                labelId={titleId}
                size="small"
                value={String(displayValue ?? "")}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                disabled={isEnvOverridden || saving}
                sx={{ maxWidth: 320 }}
              >
                {field.enum.map((opt) => (
                  <MenuItem key={opt} value={opt}>
                    {opt}
                  </MenuItem>
                ))}
              </Select>
            ) : (
              <TextField
                size="small"
                value={String(displayValue ?? "")}
                onChange={(e) => {
                  const raw = e.target.value;
                  setValues((prev) => ({
                    ...prev,
                    [field.key]:
                      field.type === "number" || field.type === "integer"
                        ? raw === ""
                          ? ""
                          : Number(raw)
                        : raw,
                  }));
                }}
                disabled={isEnvOverridden || saving}
                type={
                  !isEnvOverridden && (field.type === "number" || field.type === "integer")
                    ? "number"
                    : field.format === "url"
                      ? "url"
                      : "text"
                }
                slotProps={{
                  htmlInput: {
                    "aria-labelledby": titleId,
                    min: field.minimum,
                    max: field.maximum,
                    step: field.type === "integer" ? 1 : "any",
                  },
                }}
                placeholder={field.default !== undefined ? String(field.default) : undefined}
                sx={{ maxWidth: 480 }}
              />
            )}
          </Stack>
        );
      })}

      <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
        <Button
          variant="contained"
          size="small"
          startIcon={saving ? <CircularProgress size={14} /> : <SaveIcon />}
          onClick={() => void save()}
          disabled={saving || changedKeys.length === 0 || draft.conflicts.length > 0}
        >
          {changedKeys.length > 0 ? t("saveChanged", { count: changedKeys.length }) : t("save")}
        </Button>
        {draft.dirty && (
          <Button size="small" disabled={saving} onClick={() => draft.discard()}>
            {t("discard")}
          </Button>
        )}
      </Stack>
    </Stack>
  );
}
