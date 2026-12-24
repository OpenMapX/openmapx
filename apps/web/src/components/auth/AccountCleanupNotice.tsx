"use client";

import Alert from "@mui/material/Alert";
import { useTranslations } from "next-intl";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useAccountSettingsStore } from "@/stores/accountSettingsStore";

/** Cleanup can finish after the deleted account's avatar has unmounted. */
export function AccountCleanupNotice() {
  const tAccount = useTranslations("account");
  const cleanupIncomplete = useAccountSettingsStore((state) => state.cleanupIncomplete);
  const setCleanupIncomplete = useAccountSettingsStore((state) => state.setCleanupIncomplete);
  return (
    <BottomNotice
      open={cleanupIncomplete}
      onClose={(_event, reason) => {
        if (reason !== "clickaway") setCleanupIncomplete(false);
      }}
    >
      <Alert severity="warning" onClose={() => setCleanupIncomplete(false)}>
        {tAccount("deviceCleanupIncomplete")}
      </Alert>
    </BottomNotice>
  );
}
