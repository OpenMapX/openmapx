"use client";

import CloseIcon from "@mui/icons-material/Close";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import IconButton from "@mui/material/IconButton";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useAuthReturn } from "@/lib/authReturn";
import { type AuthNotice as Notice, useAuthNoticeStore } from "@/stores/authNoticeStore";
import { ConfirmEmailDialog } from "./ConfirmEmailDialog";

/** The notice with its action, which asks for the address of an expired confirmation link. */
export function AuthNoticeAlert({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  const t = useTranslations("auth");
  const tAccount = useTranslations("account");
  const tCommon = useTranslations("common");
  const [confirming, setConfirming] = useState(false);

  if (confirming && notice.kind === "confirmation-expired")
    return <ConfirmEmailDialog returnUrl={notice.returnUrl} onClose={onClose} />;

  const text = (): string => {
    switch (notice.kind) {
      case "confirmation-expired":
        return t("confirmationLinkExpired");
      case "provider-expired":
        return t("signInExpired");
      case "sign-out-failed":
        return tAccount("signOutFailed");
      case "provider-refused": {
        const { provider, reason, step } = notice;
        if (reason === "taken") return tAccount("providerTaken", { provider });
        if (step === "sign-in")
          return t(reason === "cancelled" ? "oauthSignInCancelled" : "oauthSignInFailed", {
            provider,
          });
        return tAccount(reason === "cancelled" ? "linkCancelled" : "failedLink", { provider });
      }
    }
  };

  return (
    <Alert
      severity={
        notice.kind === "provider-refused" && notice.reason === "cancelled" ? "info" : "error"
      }
      action={
        <>
          {notice.kind === "confirmation-expired" && (
            <Button color="inherit" size="small" onClick={() => setConfirming(true)}>
              {t("sendNewMessage")}
            </Button>
          )}
          <IconButton color="inherit" size="small" aria-label={tCommon("close")} onClick={onClose}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </>
      }
    >
      {text()}
    </Alert>
  );
}

/**
 * Says why a sign-in, a new connection or a sign-out did not happen when the
 * dialog or menu it started in is gone. Mount it outside the session boundary,
 * which remounts everything inside when the session changes. A sign-in dialog
 * that stays open takes the notice over.
 */
export function AuthNotice() {
  const { notice, clear } = useAuthNoticeStore();

  useAuthReturn();

  return (
    notice && (
      <BottomNotice open persistent>
        <Box>
          <AuthNoticeAlert notice={notice} onClose={clear} />
        </Box>
      </BottomNotice>
    )
  );
}
