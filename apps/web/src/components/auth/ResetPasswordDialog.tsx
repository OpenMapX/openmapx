"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogContent from "@mui/material/DialogContent";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useCallback, useState } from "react";
import { PasswordField } from "@/components/auth/PasswordField";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { useResetPasswordFlow } from "./useResetPasswordFlow";

function ResetPasswordFlowDialog({
  token,
  errorParam,
  onClose,
}: {
  token: string | null;
  errorParam: string | null;
  onClose: () => void;
}) {
  const t = useTranslations("auth");
  const {
    newPassword,
    setNewPassword,
    invalidLink,
    loading,
    displayedError,
    success,
    handleClose,
    handleSubmit,
  } = useResetPasswordFlow({
    token,
    errorParam,
    failedResetMessage: t("failedResetPassword"),
    onClose,
  });

  return (
    <Dialog open onClose={handleClose} maxWidth="xs" fullWidth>
      <DialogHeader title={t("resetPassword")} onClose={handleClose} />
      <DialogContent>
        {success ? (
          <Alert severity="success">{t("passwordResetSuccess")}</Alert>
        ) : invalidLink ? (
          <>
            <Alert severity="error" sx={{ mb: 2 }}>
              {t("invalidResetLink")}
            </Alert>
            <Button variant="contained" fullWidth onClick={handleClose}>
              {t("backToSignIn")}
            </Button>
          </>
        ) : (
          <Box component="form" onSubmit={handleSubmit}>
            {displayedError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {displayedError}
              </Alert>
            )}
            <PasswordField
              required
              toggleLabel={t("togglePasswordVisibility")}
              label={t("newPassword")}
              value={newPassword}
              onChange={setNewPassword}
              mb={2}
              autoComplete="new-password"
              autoFocus
            />
            <Button type="submit" variant="contained" fullWidth disabled={loading || !newPassword}>
              {loading ? <CircularProgress size={22} color="inherit" /> : t("resetPassword")}
            </Button>
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ResetPasswordDialogInner() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // Better Auth redirects with ?token=... or ?error=...
  // We only treat "token" as a reset token when it looks like one (not a session/other token).
  // Better Auth's reset callback always sets callbackURL — so the presence of "token" on the
  // home page after a redirect means it's a password-reset token.
  const token = searchParams.get("token");
  const errorParam = searchParams.get("error");

  // Only open for password-reset related params
  const isResetFlow = !!(token || errorParam === "INVALID_TOKEN");
  const flowKey = isResetFlow ? `${token ?? ""}\0${errorParam ?? ""}` : null;

  const [dismissedFlowKey, setDismissedFlowKey] = useState<string | null>(null);
  const open = flowKey !== null && dismissedFlowKey !== flowKey;

  const handleClose = useCallback(
    (closingFlowKey: string) => {
      if (closingFlowKey !== flowKey) return;
      setDismissedFlowKey(closingFlowKey);
      const params = new URLSearchParams(searchParams.toString());
      params.delete("token");
      params.delete("error");
      const remaining = params.toString();
      router.replace(remaining ? `/?${remaining}` : "/", { scroll: false });
    },
    [flowKey, router, searchParams],
  );

  if (!open || flowKey === null) return null;

  return (
    <ResetPasswordFlowDialog
      key={flowKey}
      token={token}
      errorParam={errorParam}
      onClose={() => handleClose(flowKey)}
    />
  );
}

export function ResetPasswordDialog() {
  return (
    <Suspense>
      <ResetPasswordDialogInner />
    </Suspense>
  );
}
