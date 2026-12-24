"use client";

import CloseIcon from "@mui/icons-material/Close";
import KeyIcon from "@mui/icons-material/Key";
import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import CircularProgress from "@mui/material/CircularProgress";
import DialogContent from "@mui/material/DialogContent";
import Divider from "@mui/material/Divider";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import Link from "@mui/material/Link";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { authClient, oauthProviders, useCapabilities } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useManagedTimeout } from "@/hooks/useTimers";
import {
  mobileFullScreenDialogPaperSx,
  useFullScreenOnMobile,
} from "@/integration-api/runtime/useFullScreenOnMobile";
import { normalizeEmailCode } from "@/lib/emailCode";
import { useSystemAuth } from "@/lib/mobile/useSystemAuth";

type AuthMode = "sign-in" | "sign-up" | "2fa" | "forgot-password" | "reset-password";

interface AuthDialogProps {
  open: boolean;
  onClose: () => void;
  dismissible?: boolean;
  /** Successful sign-in, distinct from dismissal. Defaults to onClose. */
  onAuthenticated?: () => void;
  /** Fixed same-origin return path supplied by the hosting page. */
  callbackPath?: string;
  /** Why the hosting page asks for this sign-in, shown above the form. */
  notice?: string;
}

export function AuthDialog({
  open,
  onClose,
  onAuthenticated,
  dismissible = true,
  callbackPath,
  notice,
}: AuthDialogProps) {
  const t = useTranslations("auth");
  const titleId = useId();
  const tMobile = useTranslations("mobileAuth");
  const systemAuth = useSystemAuth();
  const { signInProviders } = useCapabilities();
  // Hidden rather than disabled: a control that cannot lead anywhere is worse
  // than one that is not there.
  const visibleOAuthProviders = systemAuth.thirdPartyPrimarySignIn
    ? oauthProviders.filter(({ providerId }) => signInProviders.includes(providerId))
    : [];
  const tc = useTranslations("common");
  const fullScreen = useFullScreenOnMobile();
  const [mode, setMode] = useState<AuthMode>("sign-in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the shell reports that this device cannot complete a system-browser
  // sign-in; the provider and passkey buttons then stay off, since a retry
  // would fail the same way.
  const [systemAuthUnsupported, setSystemAuthUnsupported] = useState(false);
  // Sign-up requires explicit acceptance of the Terms and Privacy Policy.
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  // Sign-up is blocked until the Terms/Privacy checkbox is ticked. Gates both
  // the email submit and the OAuth buttons, and guards both handlers.
  const signupBlocked = mode === "sign-up" && !acceptedTerms;

  // 2FA state
  const [totpCode, setTotpCode] = useState("");
  const [useBackupCode, setUseBackupCode] = useState(false);

  // Password reset state
  const [resetOtp, setResetOtp] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const resetSuccessTimer = useManagedTimeout();

  const resetForm = () => {
    resetSuccessTimer.cancel();
    setEmail("");
    setPassword("");
    setName("");
    setError(null);
    setSuccessMessage(null);
    setShowPassword(false);
    setTotpCode("");
    setUseBackupCode(false);
    setResetOtp("");
    setNewPassword("");
    setAcceptedTerms(false);
  };

  const toggleMode = () => {
    setMode((m) => (m === "sign-in" ? "sign-up" : "sign-in"));
    resetForm();
  };

  const handleClose = () => {
    resetForm();
    setMode("sign-in");
    onClose();
  };

  const handleAuthenticated = () => {
    resetForm();
    setMode("sign-in");
    (onAuthenticated ?? onClose)();
  };

  const handleDialogClose = () => {
    if (dismissible) handleClose();
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    if (signupBlocked) {
      setError(t("mustAcceptTerms"));
      return;
    }
    setLoading(true);
    setError(null);
    setSuccessMessage(null);

    try {
      if (mode === "sign-up") {
        const { error: signUpError } = await authClient.signUp.email({
          email,
          password,
          name,
          callbackURL: callbackPath
            ? new URL(callbackPath, window.location.origin).href
            : window.location.origin,
        });
        if (signUpError) {
          setError(signUpError.message ?? t("signUpFailed"));
          return;
        }
        // The server answers the same for an address that already has an
        // account, and only the sign-in tells whether it must be confirmed.
        setMode("sign-in");
        setSuccessMessage(t("signUpDone"));
        return;
      }
      const { data, error: signInError } = await authClient.signIn.email({
        email,
        password,
      });
      if (signInError) {
        setError(signInError.message ?? t("signInFailed"));
        return;
      }
      if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
        setMode("2fa");
        return;
      }
      handleAuthenticated();
    } catch {
      setError(t("signInFailed"));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      if (useBackupCode) {
        const { error: backupError } = await authClient.twoFactor.verifyBackupCode({
          code: totpCode,
        });
        if (backupError) {
          setError(backupError.message ?? t("invalidBackupCode"));
          return;
        }
      } else {
        const { error: totpError } = await authClient.twoFactor.verifyTotp({
          code: totpCode,
        });
        if (totpError) {
          setError(totpError.message ?? t("signInFailed"));
          return;
        }
      }
      handleAuthenticated();
    } catch {
      setError(t("verificationFailed"));
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const { error: resetError } = await authClient.emailOtp.requestPasswordReset({
        email,
      });
      if (resetError) {
        setError(resetError.message ?? t("failedSendResetCode"));
        return;
      }
      setMode("reset-password");
      setSuccessMessage(t("verificationCodeSentEmail"));
    } catch {
      setError(t("failedSendResetCode"));
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const { error: resetError } = await authClient.emailOtp.resetPassword({
        email,
        otp: resetOtp,
        password: newPassword,
      });
      if (resetError) {
        setError(resetError.message ?? t("failedResetPassword"));
        return;
      }
      setSuccessMessage(t("passwordResetSuccess"));
      resetSuccessTimer.schedule(() => {
        resetForm();
        setMode("sign-in");
      }, 1500);
    } catch {
      setError(t("failedResetPassword"));
    } finally {
      setLoading(false);
    }
  };

  const reportSystemAuthOutcome = (outcome: "cancelled" | "failed" | "unsupported") => {
    if (outcome === "unsupported") {
      setSystemAuthUnsupported(true);
      setError(tMobile("systemAuthUnsupported"));
      return;
    }
    setError(
      outcome === "cancelled" ? tMobile("systemAuthCancelled") : tMobile("systemAuthFailed"),
    );
  };

  const handlePasskeySignIn = async () => {
    setLoading(true);
    setError(null);
    try {
      const route = systemAuth.routeFor("passkey");
      if (route === "system-browser") {
        // Platform authenticators are not available inside a WebView at all, so
        // this is not a degraded path — it is the only one that works.
        const outcome = await systemAuth.runSystemAuth("sign-in");
        if (outcome === "ok") {
          handleAuthenticated();
          return;
        }
        reportSystemAuthOutcome(outcome);
        return;
      }
      if (route === "external-browser-only") {
        setError(tMobile("openInBrowserBody"));
        return;
      }
      const { error: passkeyError } = await authClient.signIn.passkey();
      if (passkeyError) {
        setError(String(passkeyError.message ?? t("passkeySignInFailed")));
        return;
      }
      handleAuthenticated();
    } catch {
      setError(t("passkeyAuthFailed"));
    } finally {
      setLoading(false);
    }
  };

  const handleOAuthSignIn = async (providerId: string, providerName: string) => {
    if (signupBlocked) {
      setError(t("mustAcceptTerms"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const route = systemAuth.routeFor("oauth");
      if (route === "system-browser") {
        const outcome = await systemAuth.runSystemAuth("sign-in");
        // Unlike the in-page redirect, the page stays here afterwards, so the
        // form has to become usable again whatever the outcome.
        setLoading(false);
        if (outcome === "ok") {
          handleAuthenticated();
          return;
        }
        reportSystemAuthOutcome(outcome);
        return;
      }
      if (route !== "in-page") {
        setLoading(false);
        setError(tMobile("openInBrowserBody"));
        return;
      }
      await authClient.signIn.social({
        provider: providerId,
        callbackURL: callbackPath
          ? new URL(callbackPath, window.location.origin).href
          : window.location.origin,
      });
    } catch {
      setError(t("oauthSignInFailed", { provider: providerName }));
      setLoading(false);
    }
  };

  return (
    <Dialog
      open={open}
      aria-labelledby={titleId}
      onClose={handleDialogClose}
      maxWidth="xs"
      fullWidth
      fullScreen={fullScreen}
      slotProps={{ paper: { sx: [mobileFullScreenDialogPaperSx, { p: 0 }] } }}
    >
      {fullScreen && dismissible && (
        <IconButton
          onClick={handleClose}
          aria-label={tc("close")}
          sx={{ position: "absolute", top: "calc(8px + var(--omx-safe-top))", right: 8, zIndex: 1 }}
        >
          <CloseIcon />
        </IconButton>
      )}
      <DialogContent sx={{ px: 5, py: 4 }}>
        {/* Logo / Title */}
        <Box sx={{ textAlign: "center", mb: 3 }}>
          <Typography
            id={titleId}
            variant="h5"
            sx={{ fontWeight: 600, color: "text.primary", mb: 0.5 }}
          >
            {mode === "2fa"
              ? t("twoStepVerification")
              : mode === "forgot-password"
                ? t("accountRecovery")
                : mode === "reset-password"
                  ? t("resetPassword")
                  : mode === "sign-in"
                    ? t("signIn")
                    : t("createAccount")}
          </Typography>
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
            }}
          >
            {mode === "2fa"
              ? t("enterCodeFromApp")
              : mode === "forgot-password"
                ? t("enterEmailForReset")
                : mode === "reset-password"
                  ? t("enterCodeAndPassword")
                  : mode === "sign-in"
                    ? t("useYourAccount")
                    : t("createYourAccount")}
          </Typography>
        </Box>

        {notice && (
          <Alert severity="info" sx={{ mb: 2 }}>
            {notice}
          </Alert>
        )}

        {successMessage && (
          <Alert severity="success" sx={{ mb: 2 }}>
            {successMessage}
          </Alert>
        )}

        {error && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {error}
          </Alert>
        )}

        {/* Forgot password */}
        {mode === "forgot-password" ? (
          <Box component="form" onSubmit={handleForgotPassword}>
            <TextField
              fullWidth
              label={t("email")}
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              size="small"
              sx={{ mb: 2 }}
              autoComplete="email"
              autoFocus
            />
            <Button
              type="submit"
              variant="contained"
              fullWidth
              disabled={loading || !email}
              sx={{ mb: 2, py: 1.2, fontWeight: 600 }}
            >
              {loading ? <CircularProgress size={22} color="inherit" /> : t("sendResetCode")}
            </Button>
            <Box sx={{ textAlign: "center" }}>
              <Link
                component="button"
                type="button"
                variant="body2"
                onClick={() => {
                  setError(null);
                  setMode("sign-in");
                }}
                sx={{ fontWeight: 500 }}
              >
                {t("backToSignIn")}
              </Link>
            </Box>
          </Box>
        ) : mode === "reset-password" ? (
          <Box component="form" onSubmit={handleResetPassword}>
            <TextField
              fullWidth
              label={t("verificationCode")}
              value={resetOtp}
              onChange={(e) => setResetOtp(normalizeEmailCode(e.target.value))}
              required
              size="small"
              sx={{ mb: 2 }}
              autoComplete="one-time-code"
              autoFocus
            />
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
              disabled={loading || !resetOtp || !newPassword}
              sx={{ mb: 2, py: 1.2, fontWeight: 600 }}
            >
              {loading ? <CircularProgress size={22} color="inherit" /> : t("resetPassword")}
            </Button>
            <Box sx={{ textAlign: "center" }}>
              <Link
                component="button"
                type="button"
                variant="body2"
                onClick={() => {
                  setError(null);
                  setSuccessMessage(null);
                  setMode("sign-in");
                }}
                sx={{ fontWeight: 500 }}
              >
                {t("backToSignIn")}
              </Link>
            </Box>
          </Box>
        ) : mode === "2fa" ? (
          <Box component="form" onSubmit={handleVerifyTotp}>
            <TextField
              fullWidth
              label={useBackupCode ? t("backupCode") : t("sixDigitCode")}
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              required
              size="small"
              sx={{ mb: 2 }}
              autoComplete="one-time-code"
              slotProps={{
                htmlInput: useBackupCode ? {} : { inputMode: "numeric", maxLength: 6 },
              }}
              autoFocus
            />
            <Button
              type="submit"
              variant="contained"
              fullWidth
              disabled={loading || !totpCode}
              sx={{ mb: 2, py: 1.2, fontWeight: 600 }}
            >
              {loading ? <CircularProgress size={22} color="inherit" /> : t("verify")}
            </Button>
            <Box sx={{ textAlign: "center" }}>
              <Link
                component="button"
                type="button"
                variant="body2"
                onClick={() => {
                  setUseBackupCode(!useBackupCode);
                  setTotpCode("");
                  setError(null);
                }}
                sx={{ fontWeight: 500 }}
              >
                {useBackupCode ? t("useAuthenticatorApp") : t("useBackupCode")}
              </Link>
            </Box>
          </Box>
        ) : (
          <>
            {/* Email/Password form */}
            <Box component="form" onSubmit={handleEmailAuth}>
              {mode === "sign-up" && (
                <TextField
                  fullWidth
                  label={t("name")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  size="small"
                  sx={{ mb: 2 }}
                  autoComplete="name"
                />
              )}
              <TextField
                fullWidth
                label={t("email")}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                size="small"
                sx={{ mb: 2 }}
                autoComplete="email webauthn"
              />
              <TextField
                fullWidth
                label={t("password")}
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                size="small"
                sx={{ mb: 1 }}
                autoComplete={mode === "sign-in" ? "current-password webauthn" : "new-password"}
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

              {mode === "sign-in" && (
                <Typography variant="body2" sx={{ mb: 2 }}>
                  <Link
                    component="button"
                    type="button"
                    variant="body2"
                    onClick={() => {
                      setError(null);
                      setMode("forgot-password");
                    }}
                    sx={{ fontWeight: 500 }}
                  >
                    {t("forgotPassword")}
                  </Link>
                </Typography>
              )}

              {mode === "sign-up" && (
                <FormControlLabel
                  sx={{ mt: 0.5, mb: 0.5, alignItems: "flex-start" }}
                  control={
                    <Checkbox
                      checked={acceptedTerms}
                      onChange={(e) => setAcceptedTerms(e.target.checked)}
                      size="small"
                      sx={{ py: 0, mr: 0.5 }}
                    />
                  }
                  label={
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {t.rich("acceptTerms", {
                        terms: (chunks) => (
                          <Link href="/terms" target="_blank" rel="noopener noreferrer">
                            {chunks}
                          </Link>
                        ),
                        privacy: (chunks) => (
                          <Link href="/privacy" target="_blank" rel="noopener noreferrer">
                            {chunks}
                          </Link>
                        ),
                      })}
                    </Typography>
                  }
                />
              )}

              <Button
                type="submit"
                variant="contained"
                fullWidth
                disabled={loading || signupBlocked}
                sx={{ mt: 1, mb: 2, py: 1.2, fontWeight: 600 }}
              >
                {loading ? (
                  <CircularProgress size={22} color="inherit" />
                ) : mode === "sign-in" ? (
                  t("signIn")
                ) : (
                  t("createAccount")
                )}
              </Button>
            </Box>

            {(mode === "sign-in" || visibleOAuthProviders.length > 0) && (
              <Divider sx={{ my: 2 }}>
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                  }}
                >
                  {tc("or")}
                </Typography>
              </Divider>
            )}

            {/* Passkey sign-in */}
            {mode === "sign-in" && (
              <Button
                variant="outlined"
                fullWidth
                onClick={handlePasskeySignIn}
                disabled={loading || systemAuthUnsupported}
                startIcon={<KeyIcon />}
                sx={{ mb: 1.5, py: 1, fontWeight: 500 }}
              >
                {t("signInWithPasskey")}
              </Button>
            )}

            {/* OAuth provider sign-in buttons. Absent in the installed iOS
                build, where a third-party provider is a link/unlink operation on
                an existing account rather than a way into one. */}
            {visibleOAuthProviders.map((provider) => (
              <Button
                key={provider.providerId}
                variant="outlined"
                fullWidth
                onClick={() => handleOAuthSignIn(provider.providerId, provider.name)}
                disabled={loading || signupBlocked || systemAuthUnsupported}
                sx={{
                  mb: 1.5,
                  py: 1,
                  fontWeight: 500,
                  borderColor: "var(--omx-border)",
                  color: "text.primary",
                  "&:hover": {
                    borderColor: "text.primary",
                    bgcolor: "var(--omx-hover-bg)",
                  },
                }}
                startIcon={
                  <Box component="img" src={provider.icon} alt="" sx={{ width: 20, height: 20 }} />
                }
              >
                {t("continueWith", { provider: provider.name })}
              </Button>
            ))}
            {visibleOAuthProviders.length > 0 && (
              <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  display: "block",
                  mt: -0.5,
                  mb: 1.5,
                  textAlign: "center",
                  lineHeight: 1.35,
                }}
              >
                {t("oauthDirectDisclosure")}
              </Typography>
            )}

            {/* Toggle sign-in / sign-up */}
            <Box sx={{ textAlign: "center" }}>
              <Typography
                variant="body2"
                sx={{
                  color: "text.secondary",
                }}
              >
                {mode === "sign-in" ? t("noAccount") : t("haveAccount")}{" "}
                <Link
                  component="button"
                  type="button"
                  variant="body2"
                  onClick={toggleMode}
                  sx={{ fontWeight: 600 }}
                >
                  {mode === "sign-in" ? t("createAccount") : t("signIn")}
                </Link>
              </Typography>
            </Box>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
