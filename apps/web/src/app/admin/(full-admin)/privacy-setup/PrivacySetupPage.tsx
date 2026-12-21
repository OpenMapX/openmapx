"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type ResolvedSetting,
  type SettingsEditorSection,
  type SettingsEditorText,
  SystemSettings,
} from "@/components/admin/settings/SystemSettings";
import { useSectionFocus } from "@/components/admin/settings/useSettingFocus";
import { AdminPageHeader } from "@/components/admin/shared/AdminPageHeader";

const STEP_IDS = ["operator", "notifications", "retention"] as const;

function NotificationStep({ jump }: { jump?: number }) {
  const t = useTranslations("privacySetup");
  useSectionFocus("notifications", jump);
  return (
    <Stack component="section" sx={{ gap: 0.5, px: 2, py: 1, alignItems: "start" }}>
      <Typography
        id="notifications"
        tabIndex={-1}
        component="h2"
        variant="subtitle1"
        sx={{ scrollMarginTop: 80 }}
      >
        {t("steps.notifications.title")}
      </Typography>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t("notificationsOwner")}
      </Typography>
      <Button component={Link} href="/admin/settings/email">
        {t("openEmailSettings")}
      </Button>
    </Stack>
  );
}

export function PrivacySetupPage() {
  const t = useTranslations("privacySetup");
  const field = useSearchParams()?.get("field");
  const [jump, setJump] = useState({ id: "", version: 0 });
  const openStep = useCallback(
    (id: string) => setJump((previous) => ({ id, version: previous.version + 1 })),
    [],
  );
  useEffect(() => {
    const followHash = () => openStep(window.location.hash.slice(1));
    if (!field && window.location.hash) followHash();
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  }, [field, openStep]);
  const sections = useMemo<SettingsEditorSection[]>(
    () => [
      {
        id: "operator",
        groupId: "legal",
        subgroupIds: ["operator", "contact", "hosting", "governance"],
        label: t("steps.operator.title"),
        description: t("steps.operator.description"),
        defaultExpanded: true,
        jump: jump.id === "operator" ? jump.version : undefined,
        after: <NotificationStep jump={jump.id === "notifications" ? jump.version : undefined} />,
      },
      {
        id: "retention",
        jump: jump.id === "retention" ? jump.version : undefined,
        groupId: "legal",
        subgroupIds: ["retention", "sources"],
        label: t("steps.retention.title"),
        description: t("steps.retention.description"),
      },
    ],
    [t, jump],
  );

  const editorText = useMemo<SettingsEditorText>(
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

  const subgroupMeta = useMemo(
    () =>
      Object.fromEntries(
        [
          "operator",
          "contact",
          "hosting",
          "governance",
          "retention",
          "sources",
          "common",
          "emaillabs",
          "lettermint",
          "smtp",
        ].map((id) => [
          id,
          {
            label: t(`subgroups.${id}.label`),
            description: t(`subgroups.${id}.description`),
          },
        ]),
      ),
    [t],
  );

  const settingText = useCallback(
    (setting: ResolvedSetting) => ({
      label: t(`settings.${setting.key}.label`),
      description: [
        "legal.controller.postalCode",
        "legal.controller.city",
        "legal.controller.country",
      ].includes(setting.key)
        ? undefined
        : t(`settings.${setting.key}.description`),
    }),
    [t],
  );

  return (
    <Stack sx={{ gap: 2, maxWidth: 820, overflowWrap: "anywhere" }}>
      <AdminPageHeader title={t("title")} subtitle={t("subtitle")} />
      <Alert severity="info">{t("intro")}</Alert>

      <Stack
        component="nav"
        aria-label={t("stepNavigation")}
        direction="row"
        sx={{ gap: 0.5, flexWrap: "wrap" }}
      >
        {STEP_IDS.map((id) => (
          <Button
            key={id}
            component="a"
            href={`#${id}`}
            size="small"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              if (window.location.hash === `#${id}`) openStep(id);
              else window.location.hash = id;
            }}
          >
            {t(`steps.${id}.title`)}
          </Button>
        ))}
      </Stack>

      <SystemSettings
        focusKey={field && /^[a-zA-Z0-9_.-]{1,128}$/.test(field) ? field : undefined}
        sections={sections}
        showHeader={false}
        showTransfer={false}
        settingText={settingText}
        subgroupMeta={subgroupMeta}
        text={editorText}
      />
    </Stack>
  );
}
