import DownloadForOfflineIcon from "@mui/icons-material/DownloadForOffline";
import PrivacyTipIcon from "@mui/icons-material/PrivacyTip";
import TuneIcon from "@mui/icons-material/Tune";
import List from "@mui/material/List";
import Paper from "@mui/material/Paper";
import { getTranslations } from "next-intl/server";
import { RADIUS } from "@/integration-api/runtime/theme";
import { SettingsPageLink } from "./SettingsLinks";
import { SettingsPageBody, SettingsPageHeader } from "./SettingsPageHeader";

export default async function SettingsHomePage() {
  const t = await getTranslations("settings");
  const privacy = await getTranslations("account.privacyData");
  return (
    <>
      <SettingsPageHeader title={t("title")} />
      <SettingsPageBody>
        <Paper variant="outlined" sx={{ borderRadius: RADIUS.card }}>
          <List component="div" disablePadding>
            <SettingsPageLink
              href="/settings/offline"
              icon={<DownloadForOfflineIcon />}
              title={t("offline")}
              description={t("offlineDescription")}
            />
            <SettingsPageLink
              href="/settings/preferences"
              icon={<TuneIcon />}
              title={t("preferencesTitle")}
              description={t("preferencesDescription")}
            />
            <SettingsPageLink
              href="/settings/privacy"
              icon={<PrivacyTipIcon />}
              title={privacy("title")}
            />
          </List>
        </Paper>
      </SettingsPageBody>
    </>
  );
}
