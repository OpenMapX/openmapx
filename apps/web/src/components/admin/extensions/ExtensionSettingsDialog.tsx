"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import { ApiClientError } from "@openmapx/core";
import type { AdminExtensionSetting } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useExtensionSettings, useUpdateExtensionSettings } from "@/hooks/useExtensions";
import { AdminRequestError, adminErrorText } from "@/lib/admin/adminRequestError";
import {
  ExtensionSettingsForm,
  hostManaged,
  missingRequiredSettings,
  settingRefusals,
} from "./ExtensionSettingsForm";

function requestKey(): string {
  return `extension-settings-${crypto.randomUUID()}`;
}

function errorCode(error: unknown): string | undefined {
  const cause = error instanceof AdminRequestError ? error.cause : error;
  if (!(cause instanceof ApiClientError)) return undefined;
  const code = (cause.payload as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** What the form starts with: the stored non-secret values; a secret always starts empty. */
function initialValues(settings: readonly AdminExtensionSetting[]): Record<string, string> {
  return Object.fromEntries(
    settings
      .filter((setting) => !hostManaged(setting) && !setting.secret && !setting.generated)
      .map((setting) => [setting.key, setting.value ?? ""]),
  );
}

function SettingsEditor({
  save,
  extensionId,
  settings,
  onClose,
}: {
  extensionId: string;
  save: ReturnType<typeof useUpdateExtensionSettings>;
  settings: readonly AdminExtensionSetting[];
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");

  const initial = useRef(initialValues(settings)).current;
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // One key per submission of the same values: a retry after an unconfirmed
  // answer reuses it, an edit starts a new one.
  const key = useRef(requestKey());
  // The secrets the last request sent, which the dialog then cleared. Typing
  // them again is a retry of that request, not an edit: it keeps the key. A
  // different value under the kept key is refused as a reuse, and the next
  // save sends a new key.
  const refill = useRef<ReadonlySet<string>>(new Set());
  const changed = Object.fromEntries(
    settings
      .filter((setting) => !hostManaged(setting) && !setting.generated)
      .flatMap((setting) => {
        const value = values[setting.key] ?? "";
        if (setting.secret) return value === "" ? [] : [[setting.key, value]];
        return value === (initial[setting.key] ?? "") ? [] : [[setting.key, value]];
      }),
  );
  const secretKeys = new Set(settings.filter((setting) => setting.secret).map(({ key }) => key));
  const missing = missingRequiredSettings(settings, values, { prefilled: true }).length > 0;
  const nothing = Object.keys(changed).length === 0;
  const edit = (next: Record<string, string>) => {
    const edited = Object.keys({ ...values, ...next }).filter(
      (name) => (values[name] ?? "") !== (next[name] ?? ""),
    );
    if (!edited.every((name) => refill.current.has(name))) {
      key.current = requestKey();
      refill.current = new Set();
    }
    setValues(next);
    setError(null);
    setFieldErrors({});
  };
  const submit = async () => {
    if (save.isPending || nothing || missing) return;
    setError(null);
    setFieldErrors({});
    const sentSecrets = new Set(Object.keys(changed).filter((name) => secretKeys.has(name)));
    try {
      await save.mutateAsync({ id: extensionId, values: changed, idempotencyKey: key.current });
      onClose();
    } catch (caught) {
      const code = errorCode(caught);
      if (code === "IDEMPOTENCY_KEY_REUSED") {
        key.current = requestKey();
        refill.current = new Set();
        setError(t("settingsRequestConflict"));
        return;
      }
      refill.current = sentSecrets;
      const refusals = settingRefusals(caught);
      if (Object.keys(refusals).length > 0) {
        setFieldErrors(refusals);
        return;
      }
      setError(adminErrorText(caught, t("settingsSaveFailed")));
    } finally {
      // Entered secrets are held for one request only, here and as the
      // settled mutation's variables.
      save.reset();
      setValues((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => !secretKeys.has(key))),
      );
    }
  };
  return (
    <>
      <DialogContent>
        <Box sx={{ mt: 0.5 }}>
          <ExtensionSettingsForm
            settings={settings}
            values={values}
            onChange={edit}
            disabled={save.isPending}
            errors={fieldErrors}
            prefilled
          />
        </Box>
        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button autoFocus onClick={onClose} disabled={save.isPending}>
          {tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          onClick={() => void submit()}
          disabled={save.isPending || nothing || missing}
        >
          {t("saveSettings")}
        </Button>
      </DialogActions>
    </>
  );
}

/** The settings of an installed extension: the stored ones, changed in place. */
export function ExtensionSettingsDialog({
  extensionId,
  extensionName,
  open,
  onClose,
}: {
  extensionId: string;
  extensionName: string;
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  const query = useExtensionSettings(extensionId, { enabled: open });
  const save = useUpdateExtensionSettings();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      busy={save.isPending}
      fullWidth
      maxWidth="sm"
      scroll="paper"
    >
      <DialogTitle>{t("extensionSettingsTitle", { name: extensionName })}</DialogTitle>
      {query.data ? (
        query.data.settings.length > 0 ? (
          <SettingsEditor
            save={save}
            // A refetch while the form is open keeps what was entered.
            key={extensionId}
            extensionId={extensionId}
            settings={query.data.settings}
            onClose={onClose}
          />
        ) : (
          <>
            <DialogContent>
              <Alert severity="info">{t("noExtensionSettings")}</Alert>
            </DialogContent>
            <DialogActions>
              <Button disabled={save.isPending} onClick={onClose}>
                {tCommon("close")}
              </Button>
            </DialogActions>
          </>
        )
      ) : (
        <>
          <DialogContent>
            {query.isError ? (
              <Alert severity="error">{t("settingsLoadFailed")}</Alert>
            ) : (
              <Box sx={{ textAlign: "center", py: 3 }}>
                <CircularProgress aria-label={tCommon("loading")} />
              </Box>
            )}
          </DialogContent>
          <DialogActions>
            <Button disabled={save.isPending} onClick={onClose}>
              {tCommon("close")}
            </Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  );
}
