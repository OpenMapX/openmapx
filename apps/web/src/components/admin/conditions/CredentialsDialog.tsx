"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { setConditionsCredentials, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import type { ConditionsAccountStanding, ConditionsDecision } from "@openmapx/core/api-contracts";
import type { CredentialSetup } from "@openmapx/integration-framework";
import { useTranslations } from "next-intl";
import { type FormEvent, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useConditionsAction } from "@/lib/admin/conditionsAdmin";
import { CredentialSetupGuide } from "../integrations/CredentialSetupGuide";
import { useAdminToast } from "../shared/AdminToast";
import { type Access, AccessChoice } from "./AccessChoice";
import { useConditionsActions } from "./ConditionsActions";
import { inForce } from "./conditionsDecision";
import { LostAnswerAlert } from "./LostAnswer";

/** The provider's own words on how to get access, as far as they have the expected form. */
function setupOf(value: unknown): CredentialSetup | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const given = value as Record<string, unknown>;
  const text = (key: string) => (typeof given[key] === "string" ? given[key] : undefined);
  return {
    url: text("url"),
    urlLabel: text("urlLabel"),
    cost: text("cost"),
    notes: text("notes"),
    steps: Array.isArray(given.steps)
      ? given.steps.filter((step): step is string => typeof step === "string")
      : undefined,
  } as CredentialSetup;
}

/**
 * Takes the whole set of one account's credentials. They go in and never come
 * back: no field shows what is held, and what was typed is forgotten as soon
 * as it was sent, whatever the answer.
 */
export function CredentialsDialog({
  account,
  onClose,
}: {
  account: ConditionsAccountStanding;
  onClose: () => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const showToast = useAdminToast();
  const { pending, error, lost, open, run, lookUp, admin } = useConditionsAction();
  const { leave } = useConditionsActions();
  const title = t("accounts.enterFor", { account: account.account });
  const [values, setValues] = useState<Record<string, string>>({});
  const [access, setAccess] = useState<Access | null>(null);
  const [reason, setReason] = useState("");
  // The deployment may have supplied this account before the first managed set.
  const asksAccess = account.accessRequired;
  const deployed = account.authority === "deployment";
  const conflict = account.authority === "both";
  const complete =
    deployed ||
    (!conflict &&
      account.fields.every(({ field, optional }) => optional || (values[field] ?? "").trim()) &&
      account.fields.some(({ field }) => (values[field] ?? "").trim()));
  const close = () => {
    leave(title, lost);
    onClose();
  };
  const settle = (decision: ConditionsDecision | undefined) => {
    if (!decision) return;
    showToast(
      deployed
        ? t("accounts.accessRecorded", { account: account.account })
        : t("accounts.saved", { account: account.account }),
    );
    onClose();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!complete || pending || open || !reason.trim() || (asksAccess && !access)) return;
    const given = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim()));
    setValues({});
    settle(
      await run(async (request) =>
        inForce(
          unwrapAdminResponse(
            await setConditionsCredentials(
              account.account,
              {
                ...(deployed ? {} : { values: given }),
                ...(access ? { access } : {}),
                // What this dialog shows. The service refuses it once the account is another.
                seen: { version: account.version, identity: account.identity },
                reason: reason.trim(),
                request,
              },
              admin.write,
            ),
          ),
          t,
        ),
      ),
    );
  };
  return (
    <Dialog open onClose={close} busy={pending} maxWidth="sm" fullWidth>
      <form onSubmit={(event) => void submit(event)} autoComplete="off">
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>
          <Stack sx={{ gap: 2, pt: 1 }}>
            {!deployed && !conflict && (
              <Typography variant="body2">{t("accounts.enterNote")}</Typography>
            )}
            {deployed && <Alert severity="warning">{t("accounts.deploymentNote")}</Alert>}
            {conflict && <Alert severity="error">{t("accounts.bothNote")}</Alert>}
            {!deployed &&
              !conflict &&
              account.fields.map(
                ({ field, title, description, optional, setup, purpose, held }) => {
                  const guide = setupOf(setup);
                  const multiline = purpose === "tls";
                  return (
                    <Stack key={field} sx={{ gap: 0.5 }}>
                      <TextField
                        label={title}
                        required={!optional}
                        type={multiline ? undefined : "password"}
                        multiline={multiline}
                        maxRows={6}
                        disabled={pending || open}
                        value={values[field] ?? ""}
                        onChange={(event) =>
                          setValues((all) => ({ ...all, [field]: event.target.value }))
                        }
                        helperText={[
                          t(held ? "accounts.fieldHeld" : "accounts.fieldEmpty"),
                          description,
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        slotProps={{
                          htmlInput: {
                            autoComplete: "off",
                            autoCorrect: "off",
                            autoCapitalize: "off",
                            spellCheck: false,
                            maxLength: 65_536,
                          },
                        }}
                      />
                      {guide && <CredentialSetupGuide setup={guide} />}
                    </Stack>
                  );
                },
              )}
            {!conflict && asksAccess && (
              <AccessChoice
                value={access}
                onChange={setAccess}
                approved={account.approved}
                disabled={pending || open}
              />
            )}
            <TextField
              required
              multiline
              label={t("reason")}
              helperText={t("reasonHelp")}
              value={reason}
              disabled={pending || open}
              onChange={(event) => setReason(event.target.value)}
              slotProps={{ htmlInput: { maxLength: 1000 } }}
            />
            {lost ? (
              <LostAnswerAlert
                lost={lost}
                pending={pending}
                failed={error !== null}
                onLookUp={() => void lookUp((decision) => inForce(decision, t)).then(settle)}
              />
            ) : (
              error && (
                <Alert severity="error">
                  {error} {!deployed && t("accounts.enterAgain")}
                </Alert>
              )
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={close} disabled={pending}>
            {common(open ? "close" : "cancel")}
          </Button>
          <Button
            type="submit"
            variant="contained"
            disabled={pending || open || !complete || !reason.trim() || (asksAccess && !access)}
            startIcon={pending ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {deployed ? t("accounts.recordAccess") : t("accounts.save")}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
