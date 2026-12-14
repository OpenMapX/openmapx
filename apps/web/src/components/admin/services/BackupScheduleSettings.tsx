"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { useAdminSettings } from "@/components/admin/settings/useAdminSettings";
import { useSettingText } from "@/lib/admin/useSettingText";

const SCHEDULE_FIELDS = [
  ["backups.scheduleEnabled", "boolean"],
  ["backups.scheduleTime", "string"],
  ["backups.keepLocal", "number"],
  ["backups.keepOffHost", "number"],
  ["backups.verifyWeekly", "boolean"],
] as const;

/** Keep the Admin page in its scroll area when following a link within this page. */
export function focusBackupRetention() {
  const age = document.getElementById("backup-retention");
  age?.scrollIntoView?.({ block: "nearest" });
  age?.focus({ preventScroll: true });
}

export function BackupScheduleSettings({
  targetConfigured = true,
  inventoryLoading = false,
  retentionDays,
}: {
  targetConfigured?: boolean;
  inventoryLoading?: boolean;
  retentionDays?: number | null;
}) {
  const t = useTranslations("adminServices.backupsPage.settings");
  const settingText = useSettingText();
  const { query, accessChanged } = useAdminSettings();
  const ageLoading = inventoryLoading && !accessChanged;
  // The list and the schedule both change the height above the anchor.
  const loading = inventoryLoading || query.isLoading;
  useEffect(() => {
    if (loading || accessChanged) return;
    const followLink = () => {
      if (window.location.hash === "#backup-retention") focusBackupRetention();
    };
    followLink();
    window.addEventListener("hashchange", followLink);
    return () => window.removeEventListener("hashchange", followLink);
  }, [accessChanged, loading]);
  const settings = query.data?.groups.find((group) => group.id === "backups")?.settings;
  const rows = SCHEDULE_FIELDS.flatMap(([key, type]) => {
    const setting = settings?.find((item) => item.key === key);
    if (!setting || setting.secret || typeof setting.value !== type) return [];
    const { value } = setting;
    const display =
      typeof value === "boolean"
        ? t(value ? "on" : "off")
        : value === ""
          ? t("defaultTime")
          : String(value);
    return [{ key, label: settingText(setting).label, display }];
  });

  return (
    <Paper component="section" variant="outlined" sx={{ p: 2 }}>
      <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 600 }}>
        {t("title")}
      </Typography>
      <Typography variant="body2" color="textSecondary">
        {t("description")}
      </Typography>
      {query.isLoading ? (
        <Skeleton variant="rounded" height={56} sx={{ mt: 2 }} />
      ) : accessChanged || query.isError || rows.length !== SCHEDULE_FIELDS.length ? (
        <Alert severity="warning" sx={{ mt: 2 }}>
          {t("unavailable")}
        </Alert>
      ) : (
        <Box
          component="dl"
          sx={{
            display: "grid",
            gridTemplateColumns: { xs: "1fr", sm: "repeat(2, 1fr)", lg: "repeat(5, 1fr)" },
            gap: 2,
            mt: 2,
            mb: 0,
          }}
        >
          {rows.map(({ key, label, display }) => (
            <Box key={key}>
              <Typography component="dt" variant="body2" color="textSecondary">
                {label}
              </Typography>
              <Typography component="dd" variant="subtitle1" sx={{ m: 0, fontWeight: 600 }}>
                {display}
                {key === "backups.keepOffHost" && !targetConfigured && (
                  <Typography
                    variant="caption"
                    component="span"
                    color="textSecondary"
                    sx={{ display: "block" }}
                  >
                    {t("keepOffHostNoTarget")}
                  </Typography>
                )}
              </Typography>
            </Box>
          ))}
        </Box>
      )}
      <Box
        component="section"
        id="backup-retention"
        aria-labelledby="backup-age-title"
        aria-busy={ageLoading}
        tabIndex={-1}
        sx={{
          mt: 2,
          pt: 2,
          borderTop: 1,
          borderColor: "divider",
          scrollMarginTop: 80,
          scrollMarginBottom: 32,
        }}
      >
        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", columnGap: 1.5 }}>
          <Typography
            component="h3"
            id="backup-age-title"
            variant="subtitle1"
            sx={{ fontWeight: 600 }}
          >
            {t("ageTitle")}
          </Typography>
          {ageLoading ? (
            <Skeleton width={80} />
          ) : (
            <Typography variant="subtitle1">
              {accessChanged || retentionDays == null
                ? t("ageUnavailable")
                : t("ageDays", { days: retentionDays })}
            </Typography>
          )}
        </Box>
        <Typography variant="body2" color="textSecondary" sx={{ overflowWrap: "anywhere" }}>
          {t("ageHelp")}
        </Typography>
      </Box>
    </Paper>
  );
}
