import DeleteIcon from "@mui/icons-material/Delete";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import type { User } from "@openmapx/core";
import { authClient } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { clearPrivateDeviceData } from "@/lib/accountDeletionCleanup";
import { reachableEmail } from "@/lib/accountEmail";
import {
  type AccountMessage,
  FreshSignInPrompt,
  useCredentialRefusalMessage,
} from "../freshSignIn";
import { AccountSectionTitle } from "./shared";

export function DeletionSection({
  onDeleted,
  user,
}: {
  /** The account is gone; `cleanupIncomplete` when this device still holds some of its data. */
  onDeleted: (cleanupIncomplete: boolean) => void;
  user: User;
}) {
  const t = useTranslations("account");
  const [message, setMessage] = useState<AccountMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const queryClient = useQueryClient();
  const registry = useIntegrationRegistry();
  const refusalMessage = useCredentialRefusalMessage();
  const [confirming, setConfirming] = useState(false);

  // A recent sign-in confirms the deletion for every kind of account, so no
  // password is asked for here.
  const deleteAccount = async () => {
    setBusy(true);
    try {
      const { error } = await authClient.deleteUser({});
      if (error) {
        if (error.code === "EXTENSION_BLOCKS_ACCOUNT_DELETION") {
          setMessage({ type: "error", text: t("deletionBlockedByExtension") });
          return;
        }
        setMessage(refusalMessage(error) ?? { type: "error", text: t("failedDeleteAccount") });
        return;
      }
      const { failures } = await clearPrivateDeviceData({
        queryClient,
        integrationIds: registry.getAll().map((i) => i.id),
      });
      // The account is gone either way: the settings close, and an incomplete
      // cleanup is told where the signed-out view lands.
      onDeleted(failures > 0);
    } catch (error) {
      setMessage(refusalMessage(error) ?? { type: "error", text: t("failedDeleteAccount") });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <>
      <AccountSectionTitle danger>{t("dangerZone")}</AccountSectionTitle>
      {message?.type === "fresh-sign-in" ? (
        <FreshSignInPrompt returnPath={message.returnPath} />
      ) : (
        message && (
          <Alert severity={message.type} sx={{ mb: 1 }}>
            {message.text}
          </Alert>
        )
      )}
      <Button
        variant="outlined"
        color="error"
        size="small"
        startIcon={<DeleteIcon />}
        onClick={() => {
          setMessage(null);
          setConfirming(true);
        }}
      >
        {t("deleteAccount")}
      </Button>
      <ConfirmDialog
        open={confirming}
        title={t("deleteAccountTitle", { email: reachableEmail(user.email) ?? user.name })}
        message={t("deleteAccountWarning")}
        confirmColor="error"
        confirmLabel={t("deleteAccount")}
        onCancel={() => setConfirming(false)}
        loading={busy}
        onConfirm={deleteAccount}
      />
    </>
  );
}
