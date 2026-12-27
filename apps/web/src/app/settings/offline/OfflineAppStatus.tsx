"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import { useLocale, useTranslations } from "next-intl";
import { requestOfflineApp, useOfflineAppState } from "@/lib/offlineAppRequest";

/** Whether this browser can open OpenMapX itself, and not only its areas, without a connection. */
export function OfflineAppStatus() {
  const t = useTranslations("settings");
  const language = useLocale();
  const state = useOfflineAppState();
  if (state === "unneeded") return null;
  if (state !== "failed")
    return (
      <Alert severity={state === "saved" ? "success" : "info"} role="status">
        {t(state === "saved" ? "offlineAppSaved" : "offlineAppSaving")}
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
      {t("offlineAppFailed")}
    </Alert>
  );
}
