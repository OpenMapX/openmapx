"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import {
  type SettingsEditorSection,
  SystemSettings,
} from "@/components/admin/settings/SystemSettings";
import { useSettingText } from "@/lib/admin/useSettingText";

/**
 * The `backups.*` settings this release acts on: the daily schedule and how
 * many backups the host and the off-host target keep. The weekly restore test
 * stays stored but is not offered until a release uses it.
 */
const OFFERED_BACKUP_SETTINGS = [
  "backups.scheduleEnabled",
  "backups.scheduleTime",
  "backups.keepLocal",
  "backups.keepOffHost",
] as const;

export function BackupScheduleSettings() {
  const t = useTranslations("adminServices");
  const settingText = useSettingText();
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
