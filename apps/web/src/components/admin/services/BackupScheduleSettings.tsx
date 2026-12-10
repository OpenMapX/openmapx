"use client";

import { useTranslations } from "next-intl";
import { useCallback, useMemo } from "react";
import {
  type SettingsEditorSection,
  SystemSettings,
} from "@/components/admin/settings/SystemSettings";
import { useSettingText } from "@/lib/admin/useSettingText";

/**
 * The `backups.*` settings: the daily schedule, how many backups the host and
 * the off-host target keep, and the weekly restore test.
 */
const OFFERED_BACKUP_SETTINGS = [
  "backups.scheduleEnabled",
  "backups.scheduleTime",
  "backups.keepLocal",
  "backups.keepOffHost",
  "backups.verifyWeekly",
] as const;

export function BackupScheduleSettings({
  targetConfigured = true,
}: {
  targetConfigured?: boolean;
}) {
  const t = useTranslations("adminServices");
  const baseSettingText = useSettingText();
  const settingText = useCallback(
    (setting: Parameters<typeof baseSettingText>[0]) => {
      const text = baseSettingText(setting);
      return setting.key === "backups.keepOffHost" && !targetConfigured
        ? {
            ...text,
            description: [text.description, t("backupsPage.settings.keepOffHostNoTarget")]
              .filter(Boolean)
              .join(" "),
          }
        : text;
    },
    [baseSettingText, targetConfigured, t],
  );
  const sections = useMemo<SettingsEditorSection[]>(
    () => [
      {
        id: "backups",
        groupId: "backups",
        settingKeys: OFFERED_BACKUP_SETTINGS,
        label: t("backupsPage.settings.title"),
        description: t("backupsPage.settings.description"),
        defaultExpanded: true,
      },
    ],
    [t],
  );
  return (
    <SystemSettings
      sections={sections}
      showHeader={false}
      showTransfer={false}
      settingText={settingText}
    />
  );
}
