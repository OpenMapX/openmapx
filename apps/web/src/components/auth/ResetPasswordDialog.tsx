"use client";

import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogContent from "@mui/material/DialogContent";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { authClient } from "@openmapx/core";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useCallback, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useManagedTimeout } from "@/hooks/useTimers";

function ResetPasswordDialogInner() {
  const t = useTranslations("auth");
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
  const [newPassword, setNewPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const closeTimer = useManagedTimeout();

  const open = flowKey !== null && dismissedFlowKey !== flowKey;
  const displayedError = submitError ?? errorParam;

  const handleClose = useCallback(() => {
    closeTimer.cancel();
    setDismissedFlowKey(flowKey);
    setNewPassword("");
    setShowPassword(false);
    setSubmitError(null);
    setSuccess(false);
    const params = new URLSearchParams(searchParams.toString());
    params.delete("token");
    params.delete("error");
    const remaining = params.toString();
    router.replace(remaining ? `/?${remaining}` : "/", { scroll: false });
  }, [closeTimer, flowKey, router, searchParams]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setLoading(true);
    setSubmitError(null);
    try {
      const { error: resetError } = await authClient.resetPassword({
        newPassword,
        token,
      });
      if (resetError) {
        setSubmitError(resetError.message ?? t("failedResetPassword"));
        return;
      }
      setSuccess(true);
      closeTimer.schedule(handleClose, 2000);
    } catch {
      setSubmitError(t("failedResetPassword"));
    } finally {
      setLoading(false);
    }
  };

  if (!open) return null;

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      maxWidth="xs"
      fullWidth
      slotProps={{ paper: { sx: { borderRadius: "12px", p: 0 } } }}
    >
      <DialogContent sx={{ px: 5, py: 4 }}>
        <Box sx={{ textAlign: "center", mb: 3 }}>
          <Typography variant="h5" sx={{ fontWeight: 600, color: "text.primary", mb: 0.5 }}>
            {t("resetPassword")}
          </Typography>
        </Box>

        {success ? (
          <Alert severity="success">{t("passwordResetSuccess")}</Alert>
        ) : displayedError || !token ? (
          <>
            <Alert severity="error" sx={{ mb: 2 }}>
              {displayedError ?? t("invalidResetLink")}
            </Alert>
            <Button variant="contained" fullWidth onClick={handleClose}>
              {t("backToSignIn")}
            </Button>
          </>
        ) : (
          <Box component="form" onSubmit={handleSubmit}>
            <TextField
              fullWidth
              label={t("newPassword")}
              type={showPassword ? "text" : "password"}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              size="small"
              sx={{ mb: 2 }}
              autoComplete="new-password"
              autoFocus
              slotProps={{
                input: {
                  endAdornment: (
                    <InputAdornment position="end">
                      <IconButton
                        aria-label={t("togglePasswordVisibility")}
                        onClick={() => setShowPassword(!showPassword)}
                        edge="end"
                        size="small"
                      >
                        {showPassword ? <VisibilityOff /> : <Visibility />}
                      </IconButton>
                    </InputAdornment>
                  ),
                },
              }}
            />
            <Button
              type="submit"
              variant="contained"
              fullWidth
              disabled={loading || !newPassword}
              sx={{ py: 1.2, fontWeight: 600 }}
            >
              {loading ? <CircularProgress size={22} color="inherit" /> : t("resetPassword")}
            </Button>
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ResetPasswordDialog() {
  return (
    <Suspense>
      <ResetPasswordDialogInner />
    </Suspense>
  );
}
