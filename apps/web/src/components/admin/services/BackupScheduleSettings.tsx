"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import {
  type SettingsEditorSection,
  SystemSettings,
} from "@/components/admin/settings/SystemSettings";
import { useSettingText } from "@/lib/admin/useSettingText";

/** The five `backups.*` settings: the daily schedule, the kept counts and the weekly restore test. */
export function BackupScheduleSettings() {
  const t = useTranslations("adminServices");
  const settingText = useSettingText();
  const sections = useMemo<SettingsEditorSection[]>(
    () => [
      {
        id: "backups",
        groupId: "backups",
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
