"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import { useLocale, useTranslations } from "next-intl";
import { isInstalledShell } from "@/lib/mobile/mobileShellEnvironment";
import { requestOfflineApp, useOfflineAppState } from "@/lib/offlineAppRequest";

const BROWSER_TEXTS = {
  saving: "offlineAppSaving",
  saved: "offlineAppSaved",
  failed: "offlineAppFailed",
} as const;

/** The phone app opens a simpler map without the copy, so there the copy adds the search. */
const PHONE_APP_TEXTS = {
  saving: "offlineAppSavingInPhoneApp",
  saved: "offlineAppSavedInPhoneApp",
  failed: "offlineAppFailedInPhoneApp",
} as const;

/** Whether OpenMapX itself, and not only the areas, can be opened without a connection. */
export function OfflineAppStatus() {
  const t = useTranslations("settings");
  const language = useLocale();
  const state = useOfflineAppState();
  if (state === "unneeded") return null;
  const text = t((isInstalledShell() ? PHONE_APP_TEXTS : BROWSER_TEXTS)[state]);
  if (state !== "failed")
    return (
      <Alert severity={state === "saved" ? "success" : "info"} role="status">
        {text}
      </Alert>
    );
  return (
    <Alert
      severity="warning"
      action={
        <Button
          color="inherit"
          size="small"
          onClick={() => void requestOfflineApp(language).catch(() => {})}
        >
          {t("offlineAppRetry")}
        </Button>
      }
    >
      {text}
    </Alert>
  );
}
