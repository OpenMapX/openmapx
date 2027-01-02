"use client";

import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import {
  beginConditionsLogin,
  completeConditionsLogin,
  importConditionsLogin,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type {
  ConditionsAccountStanding,
  ConditionsDecision,
  ConditionsLoginStart,
} from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { type FormEvent, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useConditionsAction } from "@/lib/admin/conditionsAdmin";
import { useAdminToast } from "../shared/AdminToast";
import { type Access, AccessChoice } from "./AccessChoice";
import { useConditionsActions } from "./ConditionsActions";
import { inForce } from "./conditionsDecision";
import { LostAnswerAlert } from "./LostAnswer";

/** Logs in to a provider that issues tokens, or takes over a token the operator already has. */
export function LoginDialog({
  account,
  onClose,
}: {
  account: ConditionsAccountStanding;
  onClose: () => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const format = useAdminFormat();
  const showToast = useAdminToast();
  const { pending, error, lost, open, run, ask, lookUp, admin } = useConditionsAction();
  const { leave } = useConditionsActions();
  const title = t("login.for", { account: account.account });
  const [start, setStart] = useState<ConditionsLoginStart | null>(null);
  const [withToken, setWithToken] = useState(false);
  const [secret, setSecret] = useState("");
  const [access, setAccess] = useState<Access | null>(null);
  const [reason, setReason] = useState("");
  const asksAccess = account.accessRequired;
  const address = start ? safeHref(start.url) : undefined;
  const entering = (withToken || !!start) && !open;
  const ready =
    entering && !pending && !!secret.trim() && !!reason.trim() && (!asksAccess || !!access);

  const begin = async () => {
    setWithToken(false);
    setSecret("");
    const answer = await ask(async () =>
      unwrapAdminResponse(await beginConditionsLogin(account.account, admin.write)),
    );
    if (answer) setStart(answer);
  };
  const close = () => {
    leave(title, lost);
    onClose();
  };
  const settle = (decision: ConditionsDecision | undefined) => {
    if (!decision) return;
    showToast(t("login.done", { account: account.account }));
    onClose();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const given = secret.trim();
    setSecret("");
    const done = await run(async (request) => {
      const why = {
        ...(access ? { access } : {}),
        // What this dialog shows. The service refuses it once the account is another.
        seen: { version: account.version, identity: account.identity },
        reason: reason.trim(),
        request,
      };
      return inForce(
        withToken
          ? unwrapAdminResponse(
              await importConditionsLogin(
                account.account,
                { refreshToken: given, ...why },
                admin.write,
              ),
            )
          : unwrapAdminResponse(
              await completeConditionsLogin(
                account.account,
                { login: start?.login ?? "", answer: given, ...why },
                admin.write,
              ),
            ),
        t,
      );
    });
    // A code is good for one try. A new one needs a new start.
    if (!done) setStart(null);
    settle(done);
  };
  return (
    <Dialog open onClose={close} busy={pending} maxWidth="sm" fullWidth>
      <form onSubmit={(event) => void submit(event)} autoComplete="off">
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>
          <Stack sx={{ gap: 2, pt: 1 }}>
            <Typography variant="body2">{t("login.about")}</Typography>
            {account.login?.refreshedAt && (
              <Typography variant="body2">
                {t("login.refreshed", { date: format.dateTime(account.login.refreshedAt) })}
              </Typography>
            )}
            {account.login?.error && (
              <Alert severity="error" lang="en">
                {account.login.error}
              </Alert>
            )}
            {!entering && !open && (
              <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
                <Button variant="contained" disabled={pending} onClick={() => void begin()}>
                  {t("login.begin")}
                </Button>
                <Button disabled={pending} onClick={() => setWithToken(true)}>
                  {t("login.useToken")}
                </Button>
              </Stack>
            )}
            {start && address && (
              <Box role="status">
                <Typography variant="body2" sx={{ mb: 1 }}>
                  {t("login.open", { time: format.time(start.expiresAt) })}
                </Typography>
                <Button
                  component={Link}
                  href={address}
                  target="_blank"
                  rel="noopener noreferrer"
                  variant="contained"
                  startIcon={<OpenInNewIcon />}
                >
                  {t("login.openPage")}
                </Button>
              </Box>
            )}
            {start && !address && <Alert severity="error">{t("login.unsafeAddress")}</Alert>}
            {entering && (
              <>
                <TextField
                  required
                  type="password"
                  label={t(withToken ? "login.token" : "login.code")}
                  helperText={t(withToken ? "login.tokenHelp" : "login.codeHelp")}
                  value={secret}
                  disabled={pending}
                  onChange={(event) => setSecret(event.target.value)}
                  slotProps={{ htmlInput: { autoComplete: "off", maxLength: 8192 } }}
                />
                {asksAccess && (
                  <AccessChoice
                    value={access}
                    onChange={setAccess}
                    approved={account.approved}
                    disabled={pending}
                  />
                )}
                <TextField
                  required
                  multiline
                  label={t("reason")}
                  helperText={t("reasonHelp")}
                  value={reason}
                  disabled={pending}
                  onChange={(event) => setReason(event.target.value)}
                  slotProps={{ htmlInput: { maxLength: 1000 } }}
                />
              </>
            )}
            {lost ? (
              <LostAnswerAlert
                lost={lost}
                pending={pending}
                failed={error !== null}
                onLookUp={() => void lookUp((decision) => inForce(decision, t)).then(settle)}
              />
            ) : (
              error && <Alert severity="error">{error}</Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={pending}>
            {common(open ? "close" : "cancel")}
          </Button>
          {entering && (
            <Button
              type="submit"
              variant="contained"
              disabled={!ready}
              startIcon={pending ? <CircularProgress size={16} color="inherit" /> : undefined}
            >
              {t("login.finish")}
            </Button>
          )}
        </DialogActions>
      </form>
    </Dialog>
  );
}
