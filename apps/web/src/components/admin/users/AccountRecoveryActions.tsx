"use client";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { AccountProvisioningResult, AdminReauthProofRef } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { reachableEmail, useEmailText } from "@/lib/accountEmail";
import {
  type AccountRecoveryAction,
  useAccountAction,
  useAccountAdmin,
} from "@/lib/admin/accountAdmin";
import { useAccountErrorText } from "@/lib/admin/useAccountErrorText";
import { AccountMailStatus } from "./AccountMailStatus";
import { AdminReauthenticationDialog } from "./AdminReauthenticationDialog";

type User = { id: string; name: string; email: string; emailVerified: boolean };
export function AccountRecoveryActions({ user }: { user: User }) {
  const scope = useAccountAdmin();
  return (
    <RecoveryForm
      key={JSON.stringify([scope.apiUrl, scope.actorId, user.id, user.email, user.emailVerified])}
      user={user}
    />
  );
}
function focusRecoverySection(element: HTMLElement | null) {
  if (element && window.location.hash === "#account-recovery") {
    element.focus();
    element.scrollIntoView?.({ block: "start" });
  }
}
function RecoveryForm({ user }: { user: User }) {
  const t = useTranslations("adminUsers");
  const tCommon = useTranslations("common");
  const emailText = useEmailText();
  const errorText = useAccountErrorText();
  const labels: Record<AccountRecoveryAction, string> = {
    invitation: t("recoveryInvitation"),
    "verification-email": t("recoveryVerificationEmail"),
    verify: t("recoveryVerify"),
    "reset-password": t("recoveryResetPassword"),
    password: t("recoveryPassword"),
  };
  const [action, setAction] = useState<AccountRecoveryAction | null>(null),
    [confirmed, setConfirmed] = useState(false),
    [reason, setReason] = useState(""),
    [password, setPassword] = useState(""),
    [reauth, setReauth] = useState(false),
    [success, setSuccess] = useState(false),
    key = useRef<string | null>(null),
    mutation = useAccountAction<AccountProvisioningResult>(user.id, {
      viewKey: action ?? "none",
      onSuccess: () => {
        setPassword("");
        setAction(null);
        setReauth(false);
        setSuccess(true);
      },
    }),
    needsReason = action === "verify" || action === "password",
    valid =
      confirmed &&
      (!needsReason || !!reason) &&
      (action !== "password" || (password.length >= 8 && password.length <= 128)),
    edit = (run: () => void) => {
      key.current = null;
      run();
    },
    close = () => {
      mutation.invalidateOwner();
      setPassword("");
      setAction(null);
      setReauth(false);
    },
    run = (proofs: AdminReauthProofRef[]) => {
      setReauth(false);
      const proof = proofs[0];
      if (!proof || !action || !valid) return;
      key.current ??= crypto.randomUUID();
      const requestKey = key.current,
        body =
          action === "verify"
            ? { confirmed: true, reasonCode: reason, expectedEmail: user.email }
            : action === "password"
              ? { confirmed: true, reasonCode: reason, password }
              : { confirmed: true };
      mutation.mutate((client) => client.recover(action, user.id, body, proof, requestKey));
    };
  return (
    <Stack
      component="section"
      aria-labelledby="account-recovery-title"
      id="account-recovery"
      ref={focusRecoverySection}
      tabIndex={-1}
      sx={{ gap: 2, scrollMarginTop: 80 }}
    >
      <Stack sx={{ gap: 0.5 }}>
        <Typography id="account-recovery-title" component="h2" variant="subtitle1">
          {t("accountRecovery")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("recoverySignIn")}
        </Typography>
      </Stack>
      {success && <Alert severity="success">{t("accountActionCompletedCheckMail")}</Alert>}
      <AccountMailStatus userId={user.id} />
      {(
        [
          ["recoveryMail", ["invitation", "verification-email", "reset-password"]],
          ["recoveryManual", ["verify", "password"]],
        ] as const
      ).map(([title, actions]) => (
        <Stack
          key={title}
          component="section"
          aria-labelledby={title}
          sx={{ gap: 0.5, borderTop: 1, borderColor: "divider", pt: 1.5 }}
        >
          <Typography id={title} component="h3" variant="subtitle2">
            {t(title)}
          </Typography>
          {title === "recoveryMail" && (
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("passwordSetupDoesNotVerify")}
            </Typography>
          )}
          <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
            {actions.map((value) => (
              <Button
                key={value}
                variant={title === "recoveryMail" ? "outlined" : "text"}
                size="small"
                disabled={
                  mutation.isPending ||
                  (user.emailVerified && (value === "verify" || value === "verification-email"))
                }
                onClick={() => {
                  key.current = null;
                  setAction(value);
                  setConfirmed(false);
                  setReason("");
                  setPassword("");
                  setSuccess(false);
                }}
              >
                {labels[value]}
              </Button>
            ))}
          </Stack>
        </Stack>
      ))}
      <Dialog open={!!action && !reauth} onClose={close} maxWidth="xs" fullWidth>
        <DialogTitle>{action ? labels[action] : t("accountRecovery")}</DialogTitle>
        <DialogContent>
          <Stack sx={{ gap: 2, pt: 1 }}>
            <Typography>
              {user.name} ({emailText(user.email, user.id)})
            </Typography>
            {action === "verify" && (
              <Alert severity="warning">{t("thisBypassesEmailLinkVerification")}</Alert>
            )}
            {action === "password" && (
              <>
                <Alert severity="warning">{t("existingSessionsAndResetLinks")}</Alert>
                <TextField
                  label={t("temporaryPassword")}
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => edit(() => setPassword(e.target.value))}
                  slotProps={{ htmlInput: { maxLength: 128 } }}
                  disabled={mutation.isPending}
                />
              </>
            )}
            {needsReason && (
              <TextField
                select
                label={t("reason")}
                value={reason}
                onChange={(e) => edit(() => setReason(e.target.value))}
                disabled={mutation.isPending}
                slotProps={{ select: { native: true } }}
              >
                <option value="">{t("selectAReason")}</option>
                <option value="identity_verified_out_of_band">
                  {t("identityVerifiedOutOfBand")}
                </option>
                <option value="account_recovery">{t("accountRecovery")}</option>
                <option value="operator_request">{t("operatorRequest")}</option>
              </TextField>
            )}
            <FormControlLabel
              control={
                <Checkbox
                  checked={confirmed}
                  onChange={(e) => edit(() => setConfirmed(e.target.checked))}
                  disabled={mutation.isPending}
                />
              }
              label={t("iConfirmThisActionFor", {
                email:
                  reachableEmail(user.email) ??
                  t("nameEmail", { name: user.name, email: emailText(user.email, user.id) }),
              })}
            />
            {mutation.error && <Alert severity="error">{errorText(mutation.error)}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close}>{tCommon("cancel")}</Button>
          <Button disabled={!valid || mutation.isPending} onClick={() => setReauth(true)}>
            {t("confirmAdministratorSignIn")}
          </Button>
        </DialogActions>
      </Dialog>
      {reauth && action && (
        <AdminReauthenticationDialog
          purpose={
            action === "verify"
              ? "user.email.verify"
              : action === "password"
                ? "user.password.set"
                : action === "reset-password"
                  ? "user.password_reset.send"
                  : "user.invitation.send"
          }
          targetId={user.id}
          onCompleted={run}
          onClose={() => setReauth(false)}
        />
      )}
    </Stack>
  );
}
