"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Typography from "@mui/material/Typography";
import { API_ENDPOINTS, type User, useSession } from "@openmapx/core";
import type { AuthPurpose } from "@openmapx/core/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AuthDialog } from "@/components/auth/AuthDialog";
import { ConnectedAccountsSection } from "@/components/auth/accountSettings/ConnectedAccountsSection";
import { PasskeysSection } from "@/components/auth/accountSettings/PasskeysSection";
import { type AccountMessage, FreshSignInPrompt } from "@/components/auth/freshSignIn";
import { useAccountCredentials } from "@/components/auth/useAccountCredentials";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useEmailText } from "@/lib/accountEmail";
import { ACCOUNT_CHANGE_CODE } from "@/lib/mobile/systemAuth";
import { OsmPermissions } from "./OsmPermissions";

/**
 * The page the installed app opens in the system browser.
 *
 * It exists because embedded user agents are not a durable contract for OAuth or
 * WebAuthn. Everything the user does here is ordinary web sign-in on the real
 * origin, with the real URL bar visible — which is the security property that
 * makes this worth the complexity in the first place.
 *
 * Someone who came to sign in only confirms it here. For every other purpose the
 * change itself happens on this page, on the account this browser is signed in
 * to, and the app reads its own account again afterwards. The two can differ, so
 * the page names the account and sends nothing of its session back.
 *
 * Three things this page must never do, in decreasing order of how bad it would
 * be: put the one-time token anywhere in the URL, accept a redirect target from
 * a query parameter, or keep any of it after the redirect. The callback is a
 * fixed path on this page's own origin, which the association files under
 * `/.well-known` bind to the configured app, so the OS routes the callback to
 * that app. Nothing on this page chooses where the user goes next.
 */

/** The verified-link path the app waits for. */
const CALLBACK_PATH = "/mobile-auth/callback";

export interface MobileAuthClientProps {
  purpose: AuthPurpose;
  state: string;
  codeChallenge: string;
  /** The provider sent the person back here without a result. */
  providerFailed?: boolean;
}

type Phase = "idle" | "working" | "error";

export function MobileAuthClient({
  purpose,
  state,
  codeChallenge,
  providerFailed = false,
}: MobileAuthClientProps) {
  const t = useTranslations("mobileAuth");
  const tAccount = useTranslations("account");
  const emailText = useEmailText();
  const { apiUrl } = useEnv();
  const { data: session, isPending } = useSession();
  const [phase, setPhase] = useState<Phase>(providerFailed ? "error" : "idle");
  const authenticated = Boolean(session);
  // better-auth reports every refetch of an empty session as pending, and the
  // password step triggers one just before it asks for a two-factor code.
  // Hiding the dialog then would remount it on its password form, so only the
  // first session check keeps it hidden.
  const [sessionChecked, setSessionChecked] = useState(!isPending);
  useEffect(() => {
    if (!isPending) setSessionChecked(true);
  }, [isPending]);
  // Signing in and connecting happen here, in the real browser, where OAuth
  // providers and platform passkeys work. Every route returns to this exact handoff
  // so the app's state and challenge survive a provider round trip.
  const returnPath = useMemo(() => {
    const query = new URLSearchParams({
      purpose,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    return `/mobile-auth?${query.toString()}`;
  }, [codeChallenge, purpose, state]);

  const purposeText = useMemo(() => {
    if (purpose === "link-provider") return t("purposeLinkProvider");
    if (purpose === "add-passkey") return t("purposeAddPasskey");
    return t("purposeSignIn");
  }, [purpose, t]);

  const finish = useCallback(async () => {
    // This origin's fixed callback path plus the two values the app is
    // waiting for. No token, no session data, no caller-supplied destination.
    const returnToApp = (code: string) => {
      const callback = new URL(CALLBACK_PATH, window.location.origin);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", state);
      window.location.replace(callback.toString());
    };

    setPhase("working");
    if (purpose !== "sign-in") {
      returnToApp(ACCOUNT_CHANGE_CODE);
      return;
    }
    try {
      const response = await fetch(`${apiUrl.replace(/\/$/, "")}${API_ENDPOINTS.mobileAuthIssue}`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ purpose, state, codeChallenge }),
      });
      if (!response.ok) {
        setPhase("error");
        return;
      }
      const body = (await response.json()) as { callbackCode?: unknown };
      if (typeof body.callbackCode !== "string") {
        setPhase("error");
        return;
      }
      returnToApp(body.callbackCode);
    } catch {
      setPhase("error");
    }
  }, [apiUrl, codeChallenge, purpose, state]);

  const cancel = useCallback(() => {
    // Closing is the honest cancel: the app treats a dismissed browser as
    // cancelled, and nothing has been issued.
    window.close();
  }, []);

  return (
    <Box sx={{ textAlign: "center" }}>
      <Typography component="h1" variant="h5" sx={{ mb: 1 }}>
        {authenticated && purpose !== "sign-in" ? tAccount("accountSettings") : t("title")}
      </Typography>
      <Typography sx={{ mb: 3, color: "text.secondary" }}>{purposeText}</Typography>

      {!authenticated && sessionChecked && (
        <>
          <Alert severity="info" sx={{ mb: 3, textAlign: "left" }}>
            {t("signInFirst")}
          </Alert>
          <AuthDialog open dismissible={false} onClose={() => {}} callbackPath={returnPath} />
        </>
      )}

      {phase === "error" && (
        <Alert severity="error" role="alert" sx={{ mb: 3, textAlign: "left" }}>
          {t(purpose === "sign-in" ? "failed" : "changeFailed")}
        </Alert>
      )}

      {session && purpose !== "sign-in" && (
        <Box sx={{ mb: 3, textAlign: "left" }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {session.user.name}
          </Typography>
          <Typography variant="body2" sx={{ mb: 2, color: "text.secondary" }}>
            {emailText(session.user.email)}
          </Typography>
          <CredentialChange purpose={purpose} user={session.user} callbackPath={returnPath} />
        </Box>
      )}

      <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
        <Button
          variant="contained"
          disabled={!authenticated || isPending || phase === "working"}
          onClick={() => void finish()}
          startIcon={phase === "working" ? <CircularProgress size={16} /> : undefined}
        >
          {t("continueToApp")}
        </Button>
        <Button variant="text" onClick={cancel} disabled={phase === "working"}>
          {t("cancel")}
        </Button>
      </Box>
    </Box>
  );
}

function CredentialChange({
  purpose,
  user,
  callbackPath,
}: {
  purpose: AuthPurpose;
  user: User;
  callbackPath: string;
}) {
  const [message, setMessage] = useState<AccountMessage | null>(null);
  const credentials = useAccountCredentials(user.id, setMessage, callbackPath);
  return (
    <>
      {message && (
        <Box sx={{ mb: 2 }}>
          {message.type === "fresh-sign-in" ? (
            <FreshSignInPrompt returnPath={message.returnPath} />
          ) : (
            <Alert severity={message.type}>{message.text}</Alert>
          )}
        </Box>
      )}
      {purpose === "add-passkey" ? (
        <PasskeysSection credentials={credentials} />
      ) : (
        <>
          <ConnectedAccountsSection credentials={credentials} />
          <OsmPermissions credentials={credentials} />
        </>
      )}
    </>
  );
}
