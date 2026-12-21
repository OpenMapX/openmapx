"use client";

import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import MailOutlineIcon from "@mui/icons-material/MailOutlined";
import NotificationsOutlinedIcon from "@mui/icons-material/NotificationsOutlined";
import SaveIcon from "@mui/icons-material/Save";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormHelperText from "@mui/material/FormHelperText";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Skeleton from "@mui/material/Skeleton";
import Snackbar from "@mui/material/Snackbar";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  sendAdminTestEmail,
  testAdminAttentionNotification,
  unwrapAdminResponse,
  updateAdminSettings,
} from "@openmapx/core/api-admin-sdk";
import type { AdminSetting, AdminSettingsGroup } from "@openmapx/core/api-contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type ReactNode, useMemo, useState } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminDraft } from "@/lib/admin/useAdminDraft";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { ErrorState } from "../shared/ErrorState";
import { AuthPolicySettings } from "./AuthPolicySettings";
import { ConfigurationMigrationPanel } from "./ConfigurationMigrationPanel";
import {
  configuredEmailProvider,
  EMAIL_PROVIDER_NAMES,
  EmailSettingsSection,
  savedEmailProvider,
} from "./EmailSettingsSection";

import { useAdminSettings } from "./useAdminSettings";
import { useSettingFocus } from "./useSettingFocus";

export type ResolvedSetting = AdminSetting;

function isVisible(setting: ResolvedSetting, values: Record<string, unknown>): boolean {
  const cond = setting.showWhen;
  if (!cond) return true;
  const current = values[cond.key];
  return Array.isArray(cond.equals)
    ? cond.equals.some((value) => value === current)
    : current === cond.equals;
}

type SettingsGroup = AdminSettingsGroup;
type SettingsUpdate = Parameters<typeof updateAdminSettings>[0];

interface SettingsSection {
  subgroup?: string;
  settings: ResolvedSetting[];
}

export interface SettingsEditorSection {
  id: string;
  groupId: string;
  settingKeys?: readonly string[];
  subgroupIds?: readonly string[];
  label: string;
  description?: string;
  defaultExpanded?: boolean;
  includeTestEmail?: boolean;
  includeTestNotification?: boolean;
}

export interface SettingsEditorText {
  envOverrides: string;
  envOverrideHelp: (envVar: string) => string;
  envSecretValue: string;
  unreadableSecret: string;
  invalidStoredValue: string;
  showSecret: string;
  hideSecret: string;
  databaseSource: string;
  save: (label: string) => string;
  saved: (label: string) => string;
  saveFailed: string;
  invalidJson: string;
  sendTestEmail: string;
  testEmailSent: string;
  testEmailFailed: string;
  loadFailed: string;
}

/** The settings editor's own wording, for pages that do not pass theirs. */
function useDefaultEditorText(): SettingsEditorText {
  const t = useTranslations("adminSettings");
  return useMemo(
    () => ({
      envOverrides: t("editor.envOverrides"),
      envOverrideHelp: (envVar) => t("editor.envOverrideHelp", { envVar }),
      envSecretValue: t("editor.envSecretValue"),
      unreadableSecret: t("editor.unreadableSecret"),
      invalidStoredValue: t("editor.invalidStoredValue"),
      showSecret: t("editor.showSecret"),
      hideSecret: t("editor.hideSecret"),
      databaseSource: t("editor.databaseSource"),
      save: (label) => t("editor.save", { label }),
      saved: (label) => t("editor.saved", { label }),
      saveFailed: t("editor.saveFailed"),
      invalidJson: t("editor.invalidJson"),
      sendTestEmail: t("editor.sendTestEmail"),
      testEmailSent: t("editor.testEmailSent"),
      testEmailFailed: t("editor.testEmailFailed"),
      loadFailed: t("editor.loadFailed"),
    }),
    [t],
  );
}

// Email and OSM query groups follow the server's subgroup IDs. The two
// operations groups below apply only to presentation.
const SUBGROUP_IDS = ["common", "emaillabs", "lettermint", "smtp", "osmQuery"] as const;
function useDefaultSubgroupMeta(): Record<string, { label: string; description?: string }> {
  const t = useTranslations("adminSettings");
  return useMemo(
    () => ({
      ...Object.fromEntries(
        SUBGROUP_IDS.map((id) => [
          id,
          { label: t(`subgroups.${id}.label`), description: t(`subgroups.${id}.description`) },
        ]),
      ),
      delivery: { label: t("notifications.delivery") },
      recovery: { label: t("notifications.recovery") },
    }),
    [t],
  );
}

function groupBySubgroup(settings: ResolvedSetting[]): SettingsSection[] {
  const sections: SettingsSection[] = [];
  for (const s of settings) {
    // Keep a single save boundary for operations, but make the restart policy
    // distinct from the channels used to report problems.
    const subgroup =
      s.group === "operations"
        ? s.key === "operations.watchdog"
          ? "recovery"
          : "delivery"
        : s.subgroup;
    const section = sections.find((entry) => entry.subgroup === subgroup);
    if (section) {
      section.settings.push(s);
    } else {
      sections.push({ subgroup, settings: [s] });
    }
  }
  return sections;
}

function SettingField({
  setting,
  value,
  onChange,
  onValidityChange,
  text,
}: {
  setting: ResolvedSetting;
  value: unknown;
  onChange: (v: unknown) => void;
  onValidityChange: (valid: boolean) => void;
  text: SettingsEditorText;
}) {
  const [showSecret, setShowSecret] = useState(false);
  const tSettings = useTranslations("adminSettings");
  // A select option the catalogue does not name shows its stored value.
  const optionLabel = (option: string) => {
    const key = `settings.${setting.key}.options.${option}`;
    return tSettings.has(key) ? tSettings(key) : option;
  };
  const disabled = setting.envOverride;
  // A stored secret the current key cannot open, or a stored value the setting
  // does not accept, until a replacement is entered.
  const isUnreadable = setting.unreadable === true && value === setting.value;
  const unreadableText = setting.secret ? text.unreadableSecret : text.invalidStoredValue;
  const help = isUnreadable ? unreadableText : setting.description;
  const helpId = help ? `setting-help-${setting.key}` : undefined;

  if (setting.key === "dataUse.approvedSources" && setting.options) {
    const selected = [
      ...new Set(
        String(value ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    const choices = new Map(setting.providerChoices?.map((item) => [item.id, item]));
    const label = (id: string) => {
      const row = choices.get(id);
      return row && row.name !== id ? row.name + " (" + id + ")" : id;
    };
    return (
      <Stack spacing={1}>
        <Autocomplete
          multiple
          getOptionLabel={label}
          getOptionDisabled={(id) =>
            !selected.includes(id) && choices.get(id)?.reason === "unqualified"
          }
          renderOption={(props, id) => {
            const row = choices.get(id);
            const { key, ...attrs } = props;
            return (
              <li key={key} {...attrs}>
                <Box>
                  {label(id)}
                  {row && (
                    <Typography variant="body2" color="textSecondary">
                      {tSettings("providerReview." + row.reason)}{" "}
                      {row.mode && tSettings("providerMode." + row.mode)}
                    </Typography>
                  )}
                </Box>
              </li>
            );
          }}
          disableCloseOnSelect
          disabled={disabled}
          options={[...new Set([...setting.options, ...selected])]}
          value={selected}
          onChange={(_, ids) => onChange(ids.join(","))}
          renderInput={(params) => (
            <TextField {...params} label={setting.label} helperText={help} />
          )}
        />
        {setting.providerChoices && (
          <details>
            <summary>{tSettings("providerCodes")}</summary>
            <Typography variant="body2">{tSettings("codeHelp")}</Typography>
            {setting.providerChoices
              .filter((row) => row.reason !== "unqualified")
              .map((row) => (
                <Typography
                  key={row.id}
                  component="div"
                  variant="body2"
                  sx={{ overflowWrap: "anywhere" }}
                >
                  {row.name} · <code>{row.code}</code>
                </Typography>
              ))}
          </details>
        )}
      </Stack>
    );
  }
  if (setting.type === "boolean") {
    return (
      <FormControl fullWidth error={isUnreadable}>
        <FormControlLabel
          sx={{ m: 0, gap: 1, justifyContent: "space-between" }}
          labelPlacement="start"
          control={
            <Switch
              checked={Boolean(value)}
              onChange={(e) => onChange(e.target.checked)}
              disabled={disabled}
              slotProps={{ input: { "aria-describedby": helpId } }}
            />
          }
          label={setting.label}
          slotProps={{ typography: { variant: "subtitle1" } }}
        />
        {help && (
          <FormHelperText id={helpId} sx={{ mx: 0 }}>
            {isUnreadable && unreadableText}
            {isUnreadable && setting.description && " "}
            {setting.description}
          </FormHelperText>
        )}
      </FormControl>
    );
  }

  if (setting.type === "select" && setting.options) {
    return (
      <FormControl size="small" fullWidth disabled={disabled} error={isUnreadable}>
        <InputLabel id={`setting-label-${setting.key}`}>{setting.label}</InputLabel>
        <Select
          labelId={`setting-label-${setting.key}`}
          aria-describedby={helpId}
          value={String(value ?? "")}
          label={setting.label}
          sx={{
            "& .MuiSelect-select.MuiInputBase-input": {
              height: "auto",
              whiteSpace: "normal",
              overflowWrap: "anywhere",
            },
          }}
          onChange={(e) => onChange(e.target.value)}
        >
          {setting.options.map((opt) => (
            <MenuItem key={opt} value={opt} sx={{ whiteSpace: "normal" }}>
              {optionLabel(opt)}
            </MenuItem>
          ))}
        </Select>
        {help && <FormHelperText id={helpId}>{help}</FormHelperText>}
      </FormControl>
    );
  }

  if (
    setting.type === "object" &&
    !Array.isArray(value) &&
    value !== null &&
    typeof value === "object" &&
    Object.values(value).every((entry) => typeof entry === "number")
  ) {
    const obj = (value && typeof value === "object" ? value : setting.value) as Record<
      string,
      unknown
    >;
    return (
      <Stack
        sx={{
          gap: 1,
          width: "100%",
          maxWidth: 520,
        }}
      >
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            fontWeight: 500,
          }}
        >
          {setting.label}
        </Typography>
        <Stack
          direction="row"
          sx={{
            gap: 1,
            flexWrap: "wrap",
          }}
        >
          {Object.entries(obj).map(([k, v]) => (
            <TextField
              key={k}
              label={k}
              size="small"
              type="number"
              value={v ?? ""}
              disabled={disabled}
              sx={{ width: 120 }}
              onChange={(e) => {
                const updated = { ...obj, [k]: Number(e.target.value) };
                onChange(updated);
              }}
            />
          ))}
        </Stack>
        {setting.description && <FormHelperText>{setting.description}</FormHelperText>}
      </Stack>
    );
  }

  if (setting.type === "object") {
    return (
      <JsonSettingField
        setting={setting}
        value={value}
        disabled={disabled}
        onChange={onChange}
        onValidityChange={onValidityChange}
        invalidJson={text.invalidJson}
      />
    );
  }

  // Secrets resolved from an env var are redacted server-side ("***") and must
  // never be displayed — show a readable note instead of masked dots. Every
  // other field (including non-secret env overrides) shows its real value so
  // the operator can see what's actually in effect.
  const isEnvSecret = setting.envOverride && setting.secret;
  const displayValue = isEnvSecret ? text.envSecretValue : String(value ?? "");
  const inputType = isEnvSecret
    ? "text"
    : setting.secret && !showSecret
      ? "password"
      : setting.type === "number"
        ? "number"
        : "text";

  return (
    <TextField
      label={setting.label}
      size="small"
      type={inputType}
      value={displayValue}
      disabled={disabled}
      error={isUnreadable}
      helperText={isUnreadable ? unreadableText : setting.description}
      onChange={(e) =>
        onChange(setting.type === "number" ? Number(e.target.value) : e.target.value)
      }
      slotProps={{
        // An empty secret still has a reveal button. Keep the label out of its way.
        inputLabel: setting.secret ? { shrink: true } : undefined,
        input:
          setting.secret && !disabled
            ? {
                endAdornment: (
                  <Button
                    size="small"
                    sx={{
                      fontSize: 12,
                      flexShrink: 0,
                      minWidth: "auto",
                      px: 1,
                      whiteSpace: "nowrap",
                    }}
                    onClick={() => setShowSecret((v) => !v)}
                  >
                    {showSecret ? text.hideSecret : text.showSecret}
                  </Button>
                ),
              }
            : undefined,
      }}
      fullWidth
    />
  );
}

function JsonSettingField({
  setting,
  value,
  disabled,
  onChange,
  onValidityChange,
  invalidJson,
}: {
  setting: ResolvedSetting;
  value: unknown;
  disabled: boolean;
  onChange: (value: unknown) => void;
  onValidityChange: (valid: boolean) => void;
  invalidJson: string;
}) {
  const [draft, setDraft] = useState(() => JSON.stringify(value ?? null, null, 2));
  const [invalid, setInvalid] = useState(false);
  const serialized = JSON.stringify(value ?? null);
  const [prevSerialized, setPrevSerialized] = useState(serialized);
  if (prevSerialized !== serialized) {
    setPrevSerialized(serialized);
    let matches = false;
    try {
      matches = JSON.stringify(JSON.parse(draft)) === serialized;
    } catch {
      /* New server values replace an invalid clean baseline. */
    }
    if (!matches) setDraft(JSON.stringify(JSON.parse(serialized), null, 2));
    setInvalid(false);
  }

  return (
    <TextField
      label={setting.label}
      value={draft}
      disabled={disabled}
      multiline
      minRows={5}
      error={invalid}
      helperText={invalid ? invalidJson : setting.description}
      onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        try {
          const parsed = JSON.parse(next) as unknown;
          setInvalid(false);
          onValidityChange(true);
          onChange(parsed);
        } catch {
          setInvalid(true);
          onValidityChange(false);
        }
      }}
      slotProps={{ htmlInput: { spellCheck: false } }}
      sx={{ width: "100%", maxWidth: 640, "& textarea": { fontFamily: "monospace" } }}
    />
  );
}

function SettingsGroupPanel({
  group,
  draft,
  onSaved,
  extra,
  description,
  anchorId,
  defaultExpanded,
  focusKey,
  flat = false,
  subgroupMeta: subgroupMetaProp,
  text,
}: {
  group: SettingsGroup;
  draft: ReturnType<typeof useAdminDraft>;
  onSaved: (msg: string) => void;
  extra?: ReactNode;
  description?: string;
  anchorId?: string;
  defaultExpanded?: boolean;
  focusKey?: string;
  flat?: boolean;
  subgroupMeta?: Record<string, { label: string; description?: string }>;
  text: SettingsEditorText;
}) {
  const t = useTranslations("adminSettings");
  const tShared = useTranslations("adminShared");
  const defaultSubgroupMeta = useDefaultSubgroupMeta();
  const subgroupMeta = subgroupMetaProp ?? defaultSubgroupMeta;
  const { apiUrl, client } = useActivityClient();
  const owner = useAdminMutationOwner(client, group.id);
  const qc = useQueryClient();
  const serverValues = Object.fromEntries(
    group.settings.map((setting) => [setting.key, setting.value]),
  );
  const [secretValues, setSecretValues] = useState<Record<string, unknown>>({});
  const [invalidSerialized, setInvalidSerialized] = useState<Record<string, string>>({});
  const [resetVersion, setResetVersion] = useState(0);
  const [expanded, setExpanded] = useState(defaultExpanded ?? group.id === "general");
  const hasFocusKey = group.settings.some((setting) => setting.key === focusKey);
  const activeFocusKey = focusKey && hasFocusKey ? focusKey : undefined;
  const [prevFocusKey, setPrevFocusKey] = useState<string | undefined>(undefined);
  if (prevFocusKey !== activeFocusKey) {
    setPrevFocusKey(activeFocusKey);
    if (activeFocusKey) setExpanded(true);
  }
  useSettingFocus(focusKey, hasFocusKey);
  const renderedValues = { ...serverValues, ...draft.values, ...secretValues };
  const invalidKeys = new Set(
    Object.entries(invalidSerialized)
      .filter(([key, serialized]) => JSON.stringify(renderedValues[key] ?? null) === serialized)
      .map(([key]) => key),
  );
  const dirtyKeys = group.settings
    .filter(
      (setting) =>
        !setting.envOverride &&
        isVisible(setting, renderedValues) &&
        (setting.secret
          ? Object.hasOwn(secretValues, setting.key) && secretValues[setting.key] !== setting.value
          : draft.dirtyKeys.includes(setting.key)),
    )
    .map((setting) => setting.key);
  const gate = group.settings.find((s) => s.key === "dataUse.localQueriesOnly");
  const resuming = gate?.value === true && renderedValues[gate.key] === false;
  const recipients = gate?.options;
  const [confirmed, setConfirmed] = useState<string>();
  const preview = JSON.stringify(recipients);
  const conflicts = draft.conflicts.filter((key) =>
    group.settings.some((setting) => setting.key === key && isVisible(setting, renderedValues)),
  );

  const save = useMutation({
    retry: false,
    mutationFn: async (confirmKey?: string) => {
      const acknowledge = draft.acknowledge;
      const execution = owner;
      const executingApiUrl = apiUrl;
      const body: SettingsUpdate = {};
      for (const s of group.settings) {
        // Confirm only the suspended permission. Leave unrelated drafts alone.
        if (
          s.envOverride ||
          (confirmKey ? s.key !== confirmKey || !s.dispatchSuspended : !dirtyKeys.includes(s.key))
        )
          continue;
        // Keep configured credentials unless the operator replaces or explicitly clears them.
        if (s.secret && renderedValues[s.key] === "***") continue;
        // Don't write fields hidden by their showWhen predicate — saving while
        // a field is hidden would clobber the stored value of the option that
        // isn't currently active.
        if (!isVisible(s, renderedValues)) continue;
        // Form values are JSON scalars or the server's own JSON; the API validates each type.
        body[s.key] = renderedValues[s.key] as SettingsUpdate[string];
      }
      const grants = group.settings.find((s) => s.key === "dataUse.approvedSources");
      if (grants?.providerChoices && body[grants.key]) {
        const codes = new Map(grants.providerChoices.map((choice) => [choice.id, choice.code]));
        body[grants.key] = String(body[grants.key])
          .split(",")
          .map((id) => codes.get(id) ?? id)
          .join(",");
      }
      if (resuming && recipients && confirmed === preview)
        body.confirmHostedRecipients = recipients;
      unwrapAdminResponse(await updateAdminSettings(body, { client }));
      if (grants && Object.hasOwn(body, grants.key))
        body[grants.key] = renderedValues[grants.key] as SettingsUpdate[string];
      delete body.confirmHostedRecipients;
      setConfirmed(undefined);
      acknowledge(
        Object.fromEntries(
          Object.entries(body).filter(([key]) =>
            group.settings.some((setting) => setting.key === key && !setting.secret),
          ),
        ),
      );
      return { body, execution, executingApiUrl };
    },
    onError: () => {
      // A lost acknowledgement can suspend dispatch even if the row still reads ON.
      void qc.invalidateQueries({ queryKey: ["admin", "settings", apiUrl] });
    },
    onSuccess: ({ body, execution, executingApiUrl }) => {
      void qc.invalidateQueries({ queryKey: ["admin", "settings", executingApiUrl] });
      if (!execution.active) return;
      setSecretValues((current) =>
        Object.fromEntries(Object.entries(current).filter(([key, value]) => body[key] !== value)),
      );
      onSaved(text.saved(group.label));
    },
  });

  const emailGroup = group.settings.some((setting) => setting.group === "email");
  const emailProvider = savedEmailProvider(serverValues);
  const visibleSettings = group.settings.filter((s) => isVisible(s, renderedValues));
  const sections = groupBySubgroup(visibleSettings);
  const firstProvider =
    emailGroup &&
    sections.find(({ subgroup }) => subgroup && Object.hasOwn(EMAIL_PROVIDER_NAMES, subgroup));
  // Reflect only the settings the operator can actually see: a setting hidden
  // by its showWhen predicate (e.g. the MapTiler key while the provider is
  // self-hosted) must not flag the whole panel as env-overridden, or the badge
  // contradicts an otherwise-editable field.
  const hasEnvOverrides = visibleSettings.some((s) => s.envOverride);

  const contents = (
    <Stack sx={{ gap: 2.5, minWidth: 0, overflowWrap: "anywhere" }}>
      {group.notices?.includes("mail-not-configured") && (
        <Alert
          severity="info"
          sx={{ flexWrap: "wrap", "& .MuiAlert-action": { ml: "auto" } }}
          action={
            <Button component={Link} href="/admin/settings/email" color="inherit" size="small">
              {t("notifications.openEmailSettings")}
            </Button>
          }
        >
          {t("notifications.mailNotConfigured")}
        </Alert>
      )}
      {focusKey &&
        group.settings.some(
          (setting) => setting.key === focusKey && !isVisible(setting, renderedValues),
        ) && <Alert severity="info">{t("hiddenSetting")}</Alert>}
      {conflicts.length > 0 && (
        <Alert
          severity="warning"
          action={
            <Button
              onClick={() => draft.keepEdits(group.settings.map((setting) => setting.key))}
              disabled={save.isPending}
            >
              {tShared("keepMyEdits")}
            </Button>
          }
        >
          {tShared("savedValuesChangedForConflicts", {
            settingLabels: conflicts
              .map((key) => group.settings.find((setting) => setting.key === key)?.label ?? key)
              .join(", "),
          })}
        </Alert>
      )}
      <Stack sx={{ gap: emailGroup ? 0 : 2.5 }}>
        {sections.map((section) => (
          <Stack key={section.subgroup ?? "__"} sx={{ minWidth: 0 }}>
            {section === firstProvider && (
              <Stack sx={{ gap: 0.5, mb: 1.5 }}>
                <Typography component="h2" variant="subtitle1">
                  {t("providers")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {configuredEmailProvider(emailProvider, serverValues)
                    ? t("savedEmailProvider", { provider: EMAIL_PROVIDER_NAMES[emailProvider] })
                    : t("noEmailProvider")}
                </Typography>
              </Stack>
            )}
            <EmailSettingsSection
              provider={emailGroup ? section.subgroup : undefined}
              label={section.subgroup ? subgroupMeta[section.subgroup]?.label : undefined}
              description={
                section.subgroup ? subgroupMeta[section.subgroup]?.description : undefined
              }
              focusKey={section.settings.find((setting) => setting.key === focusKey)?.key}
              selected={emailGroup && section.subgroup === emailProvider}
              configured={configuredEmailProvider(section.subgroup, serverValues)}
              dirty={section.settings.some((setting) => dirtyKeys.includes(setting.key))}
            >
              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))",
                  gap: 2,
                  alignItems: "start",
                }}
              >
                {section.settings.map((s) => (
                  <Stack
                    id={`setting-${s.key}`}
                    key={s.key}
                    sx={{
                      gap: 0.5,
                      minWidth: 0,
                      scrollMarginTop: 80,
                      gridColumn:
                        s.type === "object" ||
                        s.key === "operations.notifyWebhookUrl" ||
                        s.group === "policy"
                          ? "1 / -1"
                          : undefined,
                    }}
                  >
                    <SettingField
                      key={s.type === "object" || s.secret ? resetVersion : undefined}
                      setting={s}
                      value={renderedValues[s.key]}
                      onChange={(v) =>
                        s.secret
                          ? setSecretValues((previous) => ({ ...previous, [s.key]: v }))
                          : draft.setValues((previous) => ({ ...previous, [s.key]: v }))
                      }
                      onValidityChange={(valid) =>
                        setInvalidSerialized((current) => {
                          if (valid) {
                            if (!Object.hasOwn(current, s.key)) return current;
                            const { [s.key]: _, ...rest } = current;
                            return rest;
                          }
                          const serialized = JSON.stringify(renderedValues[s.key] ?? null);
                          if (current[s.key] === serialized) return current;
                          return { ...current, [s.key]: serialized };
                        })
                      }
                      text={text}
                    />
                    {s.envOverride && s.envVar ? (
                      <Typography
                        role="note"
                        tabIndex={-1}
                        variant="caption"
                        sx={{ color: "text.secondary" }}
                      >
                        {text.envOverrideHelp(s.envVar)}
                      </Typography>
                    ) : dirtyKeys.includes(s.key) || invalidKeys.has(s.key) ? (
                      <Typography variant="caption" sx={{ color: "primary.main", fontWeight: 600 }}>
                        {t("editor.unsaved")}
                      </Typography>
                    ) : (
                      s.source === "database" &&
                      !s.envOverride && (
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                          {text.databaseSource}
                        </Typography>
                      )
                    )}
                    {s.dispatchSuspended && (
                      <Alert severity="warning">
                        {s.envOverride
                          ? t("editor.overpassSuspendedLocked")
                          : s.dispatchReadFailed || s.unreadable
                            ? t("editor.overpassSuspendedReadFailed")
                            : t("editor.overpassSuspended")}
                        {!s.envOverride &&
                          !s.dispatchReadFailed &&
                          !s.unreadable &&
                          !dirtyKeys.includes(s.key) && (
                            <Box>
                              <Button
                                size="small"
                                color="inherit"
                                variant="outlined"
                                sx={{ mt: 1 }}
                                disabled={save.isPending || conflicts.includes(s.key)}
                                onClick={() => save.mutate(s.key)}
                              >
                                {t("editor.saveAgain")}
                              </Button>
                            </Box>
                          )}
                      </Alert>
                    )}
                  </Stack>
                ))}
              </Box>
            </EmailSettingsSection>
          </Stack>
        ))}
      </Stack>

      <Stack sx={{ gap: 1.5, borderTop: 1, borderColor: "divider", pt: 2 }}>
        {group.settings
          .find((s) => s.key === "dataUse.approvedSources")
          ?.providerChoices?.filter(
            (row) =>
              [
                "transitous",
                "overpass-ch-geocoding",
                "overpass-ch-routing",
                "overpass-ch-poi",
                "maptiler-satellite",
                "maptiler",
                "search-nlp-cloud",
              ].includes(row.id) ||
              String(renderedValues["dataUse.approvedSources"] ?? "")
                .split(",")
                .includes(row.id),
          )
          .map((row) => (
            <Box key={row.id} sx={{ borderTop: 1, borderColor: "divider", py: 1 }}>
              <Typography variant="subtitle2">
                {row.name} · {row.id}
              </Typography>
              <Typography variant="body2" color="textSecondary">
                {t("providerReview." + (gate?.value === true ? "localOnly" : row.reason))}{" "}
                {row.mode && t("providerMode." + row.mode)}
                {t.has("disclosure." + row.id) && " " + t("disclosure." + row.id)}
              </Typography>
            </Box>
          ))}
        {resuming && (
          <Alert severity="warning">
            {t("resumeReview")} {recipients?.join(", ")}
            <FormControlLabel
              control={
                <Checkbox
                  checked={!!preview && confirmed === preview}
                  onChange={(e) => setConfirmed(e.target.checked ? preview : undefined)}
                />
              }
              label={t("confirmResume")}
            />
          </Alert>
        )}
        {save.isError && <Alert severity="error">{text.saveFailed}</Alert>}
        <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap" }}>
          <Button
            variant="contained"
            aria-busy={save.isPending}
            size="small"
            startIcon={
              save.isPending ? <CircularProgress size={14} color="inherit" /> : <SaveIcon />
            }
            onClick={() => save.mutate(undefined)}
            disabled={
              save.isPending ||
              (resuming && (!preview || confirmed !== preview || dirtyKeys.length !== 1)) ||
              dirtyKeys.length === 0 ||
              conflicts.length > 0 ||
              invalidKeys.size > 0 ||
              visibleSettings.every((s) => s.envOverride)
            }
          >
            {flat ? t("editor.saveChanges") : text.save(group.label)}
          </Button>
          {(dirtyKeys.length > 0 || invalidKeys.size > 0) && (
            <Button
              size="small"
              disabled={save.isPending}
              onClick={() => {
                draft.discard(group.settings.map((setting) => setting.key));
                setSecretValues({});
                setInvalidSerialized({});
                // An invalid JSON draft may have no corresponding parsed value.
                setResetVersion((version) => version + 1);
                save.reset();
              }}
            >
              {tShared("discard")}
            </Button>
          )}
        </Stack>
        {extra}
      </Stack>
    </Stack>
  );
  if (flat)
    return (
      <Paper
        variant="outlined"
        component="section"
        id={anchorId}
        aria-label={group.label}
        sx={{ p: { xs: 2, sm: 2.5 }, minWidth: 0 }}
      >
        {contents}
      </Paper>
    );
  return (
    <Accordion
      id={anchorId}
      expanded={expanded}
      onChange={(_event, value) => setExpanded(value)}
      variant="outlined"
      disableGutters
      sx={{
        "&.MuiAccordion-rounded": {
          borderRadius: 2,
          overflow: "hidden",
          "&:first-of-type, &:last-of-type": { borderRadius: 2 },
        },
      }}
    >
      <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ minHeight: 48 }}>
        <Stack
          direction="row"
          sx={{
            alignItems: "center",
            gap: 1,
          }}
        >
          <Stack sx={{ gap: 0.25 }}>
            <Typography sx={{ fontWeight: 600 }}>{group.label}</Typography>
            {description && (
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {description}
              </Typography>
            )}
          </Stack>
          {hasEnvOverrides && (
            <Chip
              label={text.envOverrides}
              size="small"
              color="warning"
              variant="outlined"
              sx={{ height: 20, fontSize: 11 }}
            />
          )}
        </Stack>
      </AccordionSummary>
      <AccordionDetails sx={{ px: 2, pt: 1.5, pb: 2, borderTop: 1, borderColor: "divider" }}>
        {contents}
      </AccordionDetails>
    </Accordion>
  );
}

function TestEmailSection({
  onMsg,
  text,
}: {
  onMsg: (msg: string, sev?: "success" | "error") => void;
  text: SettingsEditorText;
}) {
  const t = useTranslations("adminSettings");
  const { client } = useActivityClient();
  const send = useMutation({
    mutationFn: async () => unwrapAdminResponse(await sendAdminTestEmail({ client })),
    onSuccess: () => onMsg(text.testEmailSent),
    onError: () => onMsg(text.testEmailFailed, "error"),
  });

  return (
    <Stack direction="row" sx={{ alignItems: "center", flexWrap: "wrap", gap: 1.5 }}>
      <Button
        aria-describedby="test-email-help"
        aria-busy={send.isPending}
        variant="outlined"
        size="small"
        startIcon={send.isPending ? <CircularProgress size={14} /> : <MailOutlineIcon />}
        onClick={() => send.mutate()}
        disabled={send.isPending}
      >
        {text.sendTestEmail}
      </Button>
      <Typography
        id="test-email-help"
        variant="body2"
        sx={{ color: "text.secondary", flex: "1 1 16rem" }}
      >
        {t("editor.testEmailHelp")}
      </Typography>
    </Stack>
  );
}

const OUTCOME_COLOR = { sent: "success", skipped: "default", failed: "error" } as const;

/** Sends one test notification on every channel and shows each channel's outcome. */
function TestNotificationSection() {
  const t = useTranslations("adminSettings");
  const { client, apiUrl } = useActivityClient();
  const queryClient = useQueryClient();
  const send = useMutation({
    retry: false,
    mutationFn: async () =>
      unwrapAdminResponse(await testAdminAttentionNotification({}, { client })),
    // A sent channel clears its delivery-failure item on the server.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["admin", "attention", apiUrl] }),
        queryClient.invalidateQueries({ queryKey: ["admin", "overview", apiUrl] }),
      ]),
  });
  return (
    <Stack sx={{ gap: 1 }}>
      <Stack direction="row" sx={{ alignItems: "center", flexWrap: "wrap", gap: 1.5 }}>
        <Button
          aria-describedby="test-notification-help"
          aria-busy={send.isPending}
          variant="outlined"
          size="small"
          startIcon={
            send.isPending ? <CircularProgress size={14} /> : <NotificationsOutlinedIcon />
          }
          onClick={() => send.mutate()}
          disabled={send.isPending}
        >
          {t("notifications.sendTest")}
        </Button>
        <Typography
          id="test-notification-help"
          variant="body2"
          sx={{ color: "text.secondary", flex: "1 1 16rem" }}
        >
          {t("notifications.testHelp")}
        </Typography>
      </Stack>
      {/* Mounted before any result, so screen readers announce what appears in it. */}
      <Stack
        role="status"
        aria-live="polite"
        aria-label={t("notifications.testResults")}
        direction="row"
        sx={{ gap: 1, flexWrap: "wrap" }}
      >
        {send.isSuccess &&
          (["email", "webhook"] as const).map((channel) => (
            <Chip
              key={channel}
              size="small"
              variant="outlined"
              color={OUTCOME_COLOR[send.data[channel]]}
              label={`${t("notifications.channel", { channel })}: ${t("notifications.outcome", {
                outcome: send.data[channel],
              })}`}
            />
          ))}
        {send.isError && (
          <Typography variant="caption" color="error">
            {t("notifications.testFailed")}
          </Typography>
        )}
      </Stack>
    </Stack>
  );
}

export function SystemSettings({
  sections,
  showHeader = true,
  showTransfer = true,
  settingText,
  subgroupMeta,
  text: textProp,
  onSettingsSaved,
  focusKey,
  flatSections = false,
}: {
  sections?: readonly SettingsEditorSection[];
  showHeader?: boolean;
  showTransfer?: boolean;
  settingText?: (setting: ResolvedSetting) => Pick<ResolvedSetting, "label" | "description">;
  subgroupMeta?: Record<string, { label: string; description?: string }>;
  text?: SettingsEditorText;
  onSettingsSaved?: () => void | Promise<void>;
  focusKey?: string;
  flatSections?: boolean;
} = {}) {
  const t = useTranslations("adminSettings");
  const defaultText = useDefaultEditorText();
  const text = textProp ?? defaultText;
  const { query, accessChanged } = useAdminSettings();
  const [toast, setToast] = useState<{ msg: string; sev: "success" | "error" } | null>(null);

  const { data, isLoading, refetch } = query;

  const ordinarySettings = (data?.groups ?? [])
    .flatMap((group) => group.settings)
    .filter((setting) => !setting.secret && !setting.envOverride && setting.source !== "env");
  const draft = useAdminDraft({
    id: "settings",
    baseline: Object.fromEntries(ordinarySettings.map((setting) => [setting.key, setting.value])),
    editableKeys: ordinarySettings.map((setting) => setting.key),
    signature: "settings-v1",
    ready: !!data,
  });

  const showToast = (msg: string, sev: "success" | "error" = "success") => setToast({ msg, sev });
  const handleSaved = (msg: string) => {
    showToast(msg);
    void onSettingsSaved?.();
  };

  const panels = useMemo(() => {
    if (!data) return [];
    const groups = data.groups
      .map((group) => ({
        ...group,
        settings: group.settings.filter(
          (setting) =>
            ![
              "osmQuery.allowPublicOverpass",
              "auth.emailVerificationRequired",
              "auth.sessionDurationHours",
              "auth.twoFaEnabled",
              "auth.passwordMinLength",
              // A list of extension ids, changed from the extension store.
              "extensions.prereleaseOptIn",
            ].includes(setting.key),
        ),
      }))
      .filter((group) => group.settings.length > 0);
    return sections
      ? sections.flatMap((section) => {
          const source = groups.find((group) => group.id === section.groupId);
          if (!source) return [];
          const settings = source.settings
            .filter(
              (setting) =>
                (!section.settingKeys || section.settingKeys.includes(setting.key)) &&
                (!section.subgroupIds ||
                  (setting.subgroup !== undefined &&
                    section.subgroupIds.includes(setting.subgroup))),
            )
            .map((setting) => ({ ...setting, ...(settingText?.(setting) ?? {}) }));
          if (settings.length === 0) return [];
          return [
            { section, group: { ...source, id: section.id, label: section.label, settings } },
          ];
        })
      : groups.map((group) => ({ section: undefined, group }));
  }, [data, sections, settingText]);

  if (isLoading) {
    return (
      <Stack
        role="status"
        aria-label={t("editor.loading")}
        aria-busy="true"
        sx={{
          gap: 2,
        }}
      >
        {[1, 2, 3, 4].map((i) => (
          <Skeleton key={i} variant="rounded" height={56} />
        ))}
      </Stack>
    );
  }

  if (!data) {
    return accessChanged ? (
      <Alert
        severity="warning"
        action={<Button onClick={() => window.location.reload()}>{t("reload")}</Button>}
      >
        {t("accessChanged")}
      </Alert>
    ) : (
      <ErrorState message={text.loadFailed} onRetry={() => void refetch()} />
    );
  }

  const showAuthPolicy =
    (!sections || sections.some((section) => section.groupId === "auth")) &&
    data.groups.some((group) => group.id === "auth");
  return (
    <Stack
      sx={{
        gap: 1.5,
      }}
    >
      {showHeader && <AdminPageHeader title={t("title")} subtitle={t("subtitle")} />}
      {showAuthPolicy && <AuthPolicySettings focusKey={focusKey} />}
      {!showAuthPolicy && panels.length === 0 && (
        <Alert
          severity="info"
          action={<Button onClick={() => void refetch()}>{t("reload")}</Button>}
        >
          {t("editor.empty")}
        </Alert>
      )}
      {panels.map(({ group, section }) => (
        <SettingsGroupPanel
          key={section?.id ?? group.id}
          group={group}
          draft={draft}
          onSaved={handleSaved}
          anchorId={section?.id}
          description={section?.description}
          defaultExpanded={section?.defaultExpanded}
          focusKey={focusKey}
          flat={flatSections}
          subgroupMeta={subgroupMeta}
          text={text}
          extra={
            section?.includeTestEmail || (!section && group.id === "email") ? (
              <TestEmailSection onMsg={showToast} text={text} />
            ) : section?.includeTestNotification || (!section && group.id === "operations") ? (
              <TestNotificationSection />
            ) : undefined
          }
        />
      ))}
      {showTransfer && <ConfigurationMigrationPanel />}
      <Snackbar
        open={!!toast}
        autoHideDuration={4000}
        onClose={() => setToast(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
      >
        <Alert
          severity={toast?.sev ?? "success"}
          onClose={() => setToast(null)}
          variant="filled"
          sx={{ width: "100%" }}
        >
          {toast?.msg}
        </Alert>
      </Snackbar>
    </Stack>
  );
}

/** Transfer utilities intentionally fetch no settings values until an operator exports. */
export function SettingsTransfer() {
  const t = useTranslations("adminSettings");
  return (
    <Stack sx={{ gap: 2, maxWidth: 900 }}>
      <AdminPageHeader title={t("transfer.title")} subtitle={t("transfer.subtitle")} />
      <ConfigurationMigrationPanel />
    </Stack>
  );
}
