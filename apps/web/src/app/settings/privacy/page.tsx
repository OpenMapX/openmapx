import { getTranslations } from "next-intl/server";
import { SettingsPageBody, SettingsPageHeader } from "../SettingsPageHeader";
import { PrivacySettingsClient } from "./PrivacySettingsClient";

export default async function PrivacySettingsPage() {
  const t = await getTranslations("account.privacyData");
  return (
    <>
      <SettingsPageHeader title={t("title")} />
      <SettingsPageBody>
        <PrivacySettingsClient />
      </SettingsPageBody>
    </>
  );
}
