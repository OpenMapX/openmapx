import LockIcon from "@mui/icons-material/Lock";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import { authClient, useRefreshAccountSessions } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { PasswordField } from "@/components/auth/PasswordField";
import { AccountSectionTitle, type SetAccountMessage } from "./shared";

export function PasswordSection({ setMessage }: { setMessage: SetAccountMessage }) {
  const t = useTranslations("account");
  const tc = useTranslations("common");
  const refreshAccountSessions = useRefreshAccountSessions();
  const [changing, setChanging] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");

  const stopChanging = () => {
    setChanging(false);
    setCurrentPassword("");
    setNewPassword("");
  };

  const changePassword = async () => {
    setMessage(null);
    try {
      const { error } = await authClient.changePassword({ currentPassword, newPassword });
      if (error) {
        setMessage({ type: "error", text: String(error.message ?? t("failedChangePassword")) });
        return;
      }
      setMessage({ type: "success", text: t("passwordChanged") });
      stopChanging();
      // The change signed out the other devices.
      void refreshAccountSessions();
    } catch {
      setMessage({ type: "error", text: t("failedChangePassword") });
    }
  };

  return (
    <>
      <AccountSectionTitle>{t("password")}</AccountSectionTitle>
      {!changing ? (
        <Box sx={{ mb: 3 }}>
          <Button size="small" startIcon={<LockIcon />} onClick={() => setChanging(true)}>
            {t("changePassword")}
          </Button>
        </Box>
      ) : (
        <Box sx={{ mb: 3 }}>
          <PasswordField
            label={t("currentPassword")}
            toggleLabel={t("toggleCurrentPasswordVisibility")}
            value={currentPassword}
            onChange={setCurrentPassword}
            autoComplete="current-password"
          />
          <PasswordField
            label={t("newPassword")}
            toggleLabel={t("toggleNewPasswordVisibility")}
            value={newPassword}
            onChange={setNewPassword}
            autoComplete="new-password"
          />
          <Box sx={{ display: "flex", gap: 1 }}>
            <Button
              variant="contained"
              size="small"
              onClick={changePassword}
              disabled={!currentPassword || !newPassword}
            >
              {t("updatePassword")}
            </Button>
            <Button variant="outlined" size="small" onClick={stopChanging}>
              {tc("cancel")}
            </Button>
          </Box>
        </Box>
      )}
    </>
  );
}
