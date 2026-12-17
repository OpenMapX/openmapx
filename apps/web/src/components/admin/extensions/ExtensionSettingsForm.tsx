"use client";

import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { ApiClientError } from "@openmapx/core";
import type {
  AdminExtensionInstallPreview,
  AdminExtensionSettingAttention,
} from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { HostCommand } from "../shared/HostCommand";
import { EXTENSION_HOST_COMMANDS } from "./ExtensionHostCommands";

type Setting = AdminExtensionInstallPreview["settings"][number] & {
  attention?: AdminExtensionSettingAttention;
};

export function hostManaged(setting: Setting) {
  return setting.targets.some(
    (target) => "capability" in target || target.component.startsWith("service:"),
  );
}

/**
 * Whether a required entry still needs a value: not generated, nothing
 * entered, and nothing stored that an empty field keeps. With `prefilled`, a
 * non-secret field shows its stored value, so emptying it clears that value.
 */
function needsValue(setting: Setting, value: string | undefined, prefilled: boolean): boolean {
  if (hostManaged(setting) || !setting.required || setting.generated || value?.trim()) return false;
  return !setting.hasValue || (prefilled && !setting.secret);
}

/** The required entries that still need a value. */
export function missingRequiredSettings(
  settings: readonly Setting[],
  values: Readonly<Record<string, string>>,
  { prefilled = false }: { prefilled?: boolean } = {},
): string[] {
  return settings
    .filter((setting) => needsValue(setting, values[setting.key], prefilled))
    .map((setting) => setting.key);
}

const SETTING_REFUSAL = /Setting "([^"]+)"(?::\s*|\s+)([^;]+)/g;

/**
 * The server's refusals of entered values, by setting key. The settings route
 * answers `INVALID_EXTENSION_SETTING` with `Setting "<key>": <reason>` joined
 * by "; ", and the install route refuses one value with `Setting "<key>" …`.
 */
export function settingRefusals(error: unknown): Record<string, string> {
  const cause = error instanceof ApiClientError ? error : (error as { cause?: unknown })?.cause;
  if (!(cause instanceof ApiClientError) || cause.status !== 400) return {};
  const payload = cause.payload as { error?: unknown } | null;
  if (typeof payload?.error !== "string") return {};
  const refusals: Record<string, string> = {};
  for (const [, key, reason] of payload.error.matchAll(SETTING_REFUSAL))
    if (key && reason && !(key in refusals)) refusals[key] = reason.trim();
  return refusals;
}

/**
 * The fields for an extension's `config[]` entries. A generated entry has no
 * field; a secret is entered in a password field that starts empty, whatever is
 * stored, and is never shown again.
 */
export function ExtensionSettingsForm({
  settings,
  values,
  onChange,
  disabled = false,
  errors = {},
  prefilled = false,
}: {
  settings: readonly Setting[];
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  disabled?: boolean;
  /** Refusals of entered values, by key, shown on their fields. */
  errors?: Readonly<Record<string, string>>;
  /** Whether `values` start with the stored non-secret values. */
  prefilled?: boolean;
}) {
  const t = useTranslations("adminExtensions");
  const targets = (setting: Setting) =>
    setting.targets.length > 0 && (
      <Typography
        variant="caption"
        component="p"
        sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
      >
        {t("settingTargets", {
          targets: setting.targets.map((target) => targetText(t, target)).join(", "),
        })}
      </Typography>
    );
  return (
    <Stack sx={{ gap: 2 }}>
      {settings.map((setting) => {
        if (hostManaged(setting) && !setting.generated)
          return (
            <Stack key={setting.key} sx={{ gap: 0.5 }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {setting.key}
              </Typography>
              <Typography variant="body2">{t("hostSetting")}</Typography>
              <HostCommand
                command={
                  setting.secret ? EXTENSION_HOST_COMMANDS.secret : EXTENSION_HOST_COMMANDS.setting
                }
              />
              {targets(setting)}
            </Stack>
          );
        if (setting.generated)
          return (
            <Stack key={setting.key} sx={{ gap: 0.25 }}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {setting.key}
              </Typography>
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {t("settingGenerated")}
              </Typography>
              {targets(setting)}
            </Stack>
          );
        const value = values[setting.key] ?? "";
        const missing = needsValue(setting, value, prefilled);
        const error = errors[setting.key];
        // A stored non-secret value that is shown in its field is changed or
        // cleared there; only an empty field over a stored value keeps it.
        const keeps = setting.hasValue && (setting.secret || !prefilled);
        const helper =
          error ??
          setting.attention?.message ??
          (missing
            ? t("settingRequired")
            : keeps
              ? t("settingKeep")
              : !setting.required
                ? t("settingOptional")
                : undefined);
        return (
          <Stack key={setting.key} sx={{ gap: 0.25 }}>
            <TextField
              label={setting.key}
              value={value}
              type={setting.secret ? "password" : "text"}
              autoComplete={setting.secret ? "new-password" : "off"}
              required={setting.required}
              disabled={disabled}
              error={Boolean(error)}
              helperText={helper}
              onChange={(event) => onChange({ ...values, [setting.key]: event.target.value })}
              slotProps={{
                htmlInput: { spellCheck: false },
                formHelperText: error ? { role: "alert" } : undefined,
              }}
              fullWidth
            />
            {targets(setting)}
          </Stack>
        );
      })}
    </Stack>
  );
}

/** Where a value goes, in words: a component's key or a capability's consumers. */
function targetText(
  t: ReturnType<typeof useTranslations<"adminExtensions">>,
  target: Setting["targets"][number],
): string {
  if ("capability" in target)
    return t("settingTargetCapability", { capability: target.capability });
  const separator = target.component.indexOf(":");
  const kind = target.component.slice(0, separator);
  const id = target.component.slice(separator + 1);
  return kind === "integration"
    ? t("settingTargetIntegration", { id, key: target.key })
    : t("settingTargetService", { id, key: target.key });
}
