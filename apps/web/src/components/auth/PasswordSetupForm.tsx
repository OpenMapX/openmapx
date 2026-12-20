"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { usePasswordSetup } from "./usePasswordSetup";

export function PasswordSetupForm() {
  const t = useTranslations("passwordSetup");
  const {
    bound,
    changed,
    confirm,
    error,
    password,
    pending,
    save,
    saved,
    setConfirm,
    setPassword,
    valid,
  } = usePasswordSetup();

  return (
    <Stack sx={{ minHeight: "100dvh", alignItems: "center", justifyContent: "center", p: 2 }}>
      <Paper variant="outlined" sx={{ p: 3, width: "100%", maxWidth: 440 }}>
        <Stack
          component="form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          sx={{ gap: 2 }}
        >
          <Typography component="h1" variant="h5">
            {t("title")}
          </Typography>
          {saved && !changed ? (
            <>
              <Alert severity="success">{t("saved")}</Alert>
              <Typography>{t("verificationSeparate")}</Typography>
            </>
          ) : (
            <>
              {bound && (!bound.token || changed) && (
                <Alert severity="error">{t(changed ? "originChanged" : "missingLink")}</Alert>
              )}
              {error && (
                <Alert severity="error">{t(error === "expired" ? "expiredLink" : "failed")}</Alert>
              )}
              <TextField
                label={t("newPassword")}
                type="password"
                autoComplete="new-password"
                value={password}
                disabled={pending}
                onChange={(event) => setPassword(event.target.value)}
                slotProps={{ htmlInput: { minLength: 8, maxLength: 128 } }}
              />
              <TextField
                label={t("confirmPassword")}
                type="password"
                autoComplete="new-password"
                value={confirm}
                disabled={pending}
                onChange={(event) => setConfirm(event.target.value)}
                slotProps={{ htmlInput: { maxLength: 128 } }}
              />
              <Typography variant="body2">{t("requirements")}</Typography>
              <Button type="submit" variant="contained" disabled={!valid || pending}>
                {t("savePassword")}
              </Button>
            </>
          )}
          <Button component={Link} href="/">
            {t("back")}
          </Button>
        </Stack>
      </Paper>
    </Stack>
  );
}
