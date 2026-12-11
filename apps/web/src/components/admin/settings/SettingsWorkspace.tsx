"use client";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import type { SETTINGS_TOPICS } from "@/lib/admin/adminNavigation";
import { useSettingText } from "@/lib/admin/useSettingText";
import { useAttentionItems } from "../attention/useAttention";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { SystemSettings } from "./SystemSettings";

const GROUPS = {
  authentication: "auth",
  email: "email",
  map: "map",
  "data-use": "policy",
  notifications: "operations",
};
const DELIVERY_FAILING = "notification-delivery-failing:";

/** A channel whose notifications keep failing, from its stored attention item. */
function DeliveryFailingAlerts() {
  const tSettings = useTranslations("adminSettings");
  const { data: items = [] } = useAttentionItems();
  return items
    .filter((item) => item.key.startsWith(DELIVERY_FAILING))
    .map((item) => (
      <Alert key={item.key} severity="warning">
        {tSettings("notifications.deliveryFailing", {
          channel: item.key.slice(DELIVERY_FAILING.length),
        })}
      </Alert>
    ));
}

export function SettingsWorkspace({ topic }: { topic: (typeof SETTINGS_TOPICS)[number] }) {
  const t = useTranslations("adminNavigation");
  const params = useSearchParams();
  const field = params.get("field");
  const settingText = useSettingText();
  return (
    <Stack sx={{ gap: 2, maxWidth: 800 }}>
      <AdminPageHeader
        title={t(`destinations.${topic}.label`)}
        subtitle={t(`destinations.${topic}.description`)}
      />
      {topic === "notifications" && <DeliveryFailingAlerts />}
      <SystemSettings
        flatSections
        key={topic}
        showHeader={false}
        showTransfer={false}
        settingText={settingText}
        focusKey={field && /^[a-zA-Z0-9_.-]{1,128}$/.test(field) ? field : undefined}
        sections={[
          {
            id: topic,
            groupId: GROUPS[topic],
            label: t(`destinations.${topic}.label`),
            defaultExpanded: true,
            includeTestEmail: topic === "email",
            includeTestNotification: topic === "notifications",
          },
        ]}
      />
      {topic === "data-use" && (
        <Button component={Link} href="/admin/privacy-setup" sx={{ alignSelf: "flex-start" }}>
          {t("privacyPolicyLink")}
        </Button>
      )}
    </Stack>
  );
}
