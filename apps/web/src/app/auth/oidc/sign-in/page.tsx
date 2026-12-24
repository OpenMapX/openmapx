"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import { authClient } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { AuthDialog } from "@/components/auth/AuthDialog";
import { PageFrame } from "@/components/ui/PageFrame";

export default function OidcSignInPage() {
  const t = useTranslations("auth.oidcProvider");
  const tc = useTranslations("common");
  const session = authClient.useSession();
  // better-auth checks the session again after a sign-up and before a
  // two-factor code. Only the first check hides the dialog, which would
  // otherwise lose its message and mode.
  const [sessionChecked, setSessionChecked] = useState(!session.isPending);
  useEffect(() => {
    if (!session.isPending) setSessionChecked(true);
  }, [session.isPending]);

  if (!sessionChecked) {
    return (
      <PageFrame centered>
        <CircularProgress aria-label={t("checkingSession")} />
      </PageFrame>
    );
  }

  if (session.error || session.data) {
    const alreadySignedIn = Boolean(session.data) && !session.error;
    return (
      <PageFrame card>
        <Typography component="h1" variant="h5" sx={{ mb: 1 }}>
          {t(alreadySignedIn ? "alreadySignedInTitle" : "sessionErrorTitle")}
        </Typography>
        <Alert severity={alreadySignedIn ? "info" : "error"} sx={{ my: 2 }}>
          {t(alreadySignedIn ? "alreadySignedInBody" : "sessionError")}
        </Alert>
        <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap" }}>
          <Button variant="contained" onClick={() => window.location.reload()}>
            {tc("retry")}
          </Button>
          <Link href="/" sx={{ alignSelf: "center", fontWeight: 600 }}>
            {t("backToOpenMapX")}
          </Link>
        </Box>
      </PageFrame>
    );
  }

  return (
    <PageFrame centered>
      <Box sx={{ maxWidth: "32rem", textAlign: "center" }}>
        <Typography component="h1" variant="h5" sx={{ mb: 1 }}>
          {t("signInTitle")}
        </Typography>
        <Typography sx={{ color: "text.secondary" }}>{t("signInBody")}</Typography>
      </Box>
      <AuthDialog open dismissible={false} onClose={() => {}} />
    </PageFrame>
  );
}
