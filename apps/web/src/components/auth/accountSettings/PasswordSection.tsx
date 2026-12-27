import LockIcon from "@mui/icons-material/Lock";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { authClient, refreshSession, useRefreshAccountSessions } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { PasswordField } from "@/components/auth/PasswordField";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { reachableEmail } from "@/lib/accountEmail";
import { normalizeEmailCode } from "@/lib/emailCode";
import { useAuthPromptStore } from "@/stores/authPromptStore";
import type { useAccountCredentials } from "../useAccountCredentials";
import { useMountedOwner } from "../useMountedOwner";
import { AccountSectionTitle, type SetAccountMessage } from "./shared";

/** The first password of an account from a provider sign-in, set with the emailed reset code. */
function SetPassword({ email, setMessage }: { email: string; setMessage: SetAccountMessage }) {
  const t = useTranslations("account");
  const tc = useTranslations("common");
  const showSignIn = useAuthPromptStore((state) => state.show);
  const [codeSent, setCodeSent] = useState(false);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const captureMounted = useMountedOwner(null);

  /** Whether the request succeeded; a failure is shown at the top of the dialog. */
  const run = async (
    request: () => Promise<{ error: { message?: string } | null }>,
    failureText: string,
  ) => {
    setMessage(null);
    setBusy(true);
    try {
      const { error } = await request();
      if (error) setMessage({ type: "error", text: error.message ?? failureText });
      return !error;
    } catch {
      setMessage({ type: "error", text: failureText });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const sendCode = async () => {
    const request = () => authClient.emailOtp.requestPasswordReset({ email });
    if (await run(request, t("failedEmailChange"))) setCodeSent(true);
  };

  const savePassword = async () => {
    const request = () => authClient.emailOtp.resetPassword({ email, otp: code, password });
    const isMounted = captureMounted();
    if (!(await run(request, t("failedChangePassword")))) return;
    // The reset ended every session of the account, including this one.
    refreshSession();
    // By now somebody else can be signed in here.
    if (isMounted()) showSignIn(t("passwordSet"));
  };

  const cancel = () => {
    setCodeSent(false);
    setCode("");
    setPassword("");
  };

  return (
    <Box sx={{ mb: 3 }}>
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        {codeSent ? t("passwordCodeSent", { email }) : t("setPasswordDescription", { email })}
      </Typography>
      {codeSent ? (
        <>
          <TextField
            fullWidth
            label={t("verificationCode")}
            value={code}
            onChange={(e) => setCode(normalizeEmailCode(e.target.value))}
            size="small"
            sx={{ mb: 1.5 }}
            autoComplete="one-time-code"
          />
          <PasswordField
            label={t("newPassword")}
            toggleLabel={t("toggleNewPasswordVisibility")}
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
          />
          <Box sx={{ display: "flex", gap: 1 }}>
            <Button
              variant="contained"
              size="small"
              onClick={savePassword}
              disabled={busy || !code || !password}
            >
              {t("setPassword")}
            </Button>
            <Button variant="outlined" size="small" onClick={cancel} disabled={busy}>
              {tc("cancel")}
            </Button>
          </Box>
        </>
      ) : (
        <Button size="small" startIcon={<LockIcon />} onClick={sendCode} disabled={busy}>
          {t("setPassword")}
        </Button>
      )}
    </Box>
  );
}

export function PasswordSection({
  credentials,
  email,
  setMessage,
}: {
  credentials: Pick<
    ReturnType<typeof useAccountCredentials>,
    "hasPassword" | "accountsFailed" | "reloadAccounts"
  >;
  email: string;
  setMessage: SetAccountMessage;
}) {
  const { hasPassword, accountsFailed, reloadAccounts } = credentials;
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

  if (hasPassword === false) {
    const reachable = reachableEmail(email);
    return (
      <>
        <AccountSectionTitle>{t("password")}</AccountSectionTitle>
        {reachable ? (
          <SetPassword key={reachable} email={reachable} setMessage={setMessage} />
        ) : (
          <Typography variant="body2" sx={{ color: "text.secondary", mb: 3 }}>
            {t("passwordNeedsEmail")}
          </Typography>
        )}
      </>
    );
  }

  return (
    <>
      <AccountSectionTitle>{t("password")}</AccountSectionTitle>
      {!changing ? (
        <Box sx={{ mb: 3 }}>
          {accountsFailed ? (
            <ResultNotice
              tone="error"
              action={{ label: tc("retry"), kind: "retry", onClick: reloadAccounts }}
            >
              {tc("loadFailed")}
            </ResultNotice>
          ) : (
            <Button
              size="small"
              startIcon={<LockIcon />}
              disabled={!hasPassword}
              onClick={() => setChanging(true)}
            >
              {t("changePassword")}
            </Button>
          )}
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
