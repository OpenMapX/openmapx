"use client";

import VisibilityIcon from "@mui/icons-material/Visibility";
import VisibilityOffIcon from "@mui/icons-material/VisibilityOff";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { IntegrationApplyReceipt } from "@openmapx/core/api-contracts";
import type { CredentialSetup } from "@openmapx/integration-framework";
import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { AdminDisplayError, adminErrorText } from "@/lib/admin/adminRequestError";
import { useIntegrationAdmin } from "@/lib/admin/integrationAdmin";
import { bindingOrCredentialRefused } from "@/lib/admin/integrationErrors";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { CredentialSetupGuide } from "./CredentialSetupGuide";

interface SetCredentialDialogProps {
  open: boolean;
  onClose: () => void;
  integrationId: string;
  credentialKey: string;
  title: string;
  description?: string;
  setup?: CredentialSetup;
  expectedRevision?: string;
}

export function SetCredentialDialog({
  open,
  onClose,
  integrationId,
  credentialKey,
  title,
  description,
  setup,
  expectedRevision,
}: SetCredentialDialogProps) {
  const t = useTranslations("adminIntegrations");
  const tCommon = useTranslations("common");
  const admin = useIntegrationAdmin();
  const owner = useAdminMutationOwner(
    admin.client,
    JSON.stringify([integrationId, credentialKey, open]),
  );

  const draft = useRef<{ scope: string; revision?: string; value: string; key: string } | null>(
    null,
  );
  const scope = JSON.stringify([admin.apiUrl, integrationId, credentialKey, open]);
  if (draft.current?.scope !== scope)
    draft.current = { scope, revision: expectedRevision, value: "", key: crypto.randomUUID() };
  const [receipt, setReceipt] = useState<IntegrationApplyReceipt | null>(null);
  const [value, setValue] = useState("");
  const [showValue, setShowValue] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prevScope, setPrevScope] = useState(scope);
  if (prevScope !== scope) {
    setPrevScope(scope);
    setReceipt(null);
    setValue("");
    setError(null);
    setShowValue(false);
  }

  const mutation = useMutation({
    mutationKey: ["integration-credential", admin.apiUrl, integrationId, credentialKey, open],
    retry: false,
    mutationFn: async () => {
      try {
        if (!draft.current?.revision)
          throw new AdminDisplayError(t("refreshCredentialMetadataBeforeSaving"));
        const revision = draft.current.revision;
        if (draft.current.value !== value)
          draft.current = { ...draft.current, value, key: crypto.randomUUID() };
        const applied = await admin.setCredential(
          integrationId,
          credentialKey,
          value,
          revision,
          draft.current.key,
        );
        void admin.refresh();
        if (!owner.active) return;
        setValue("");
        if (draft.current?.scope === scope) draft.current.value = "";
        setShowValue(false);
        setError(null);
        if (applied.runtime === "applied") onClose();
        else setReceipt(applied);
      } catch (err) {
        if (owner.active) {
          if (draft.current?.scope === scope && bindingOrCredentialRefused(err))
            draft.current.key = crypto.randomUUID();
          setError(adminErrorText(err, t("failedToSaveCredential")));
        }
        throw err;
      }
    },
  });

  function handleClose() {
    if (mutation.isPending) return;
    setValue("");
    setShowValue(false);
    setError(null);
    onClose();
  }

  function handleSave() {
    if (!value.trim()) {
      setError(t("valueCannotBeEmpty"));
      return;
    }
    setError(null);
    mutation.mutate();
  }

  return (
    <Dialog open={open} onClose={handleClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t("setCredentialTitle", { title })}</DialogTitle>
      <DialogContent>
        <Stack
          sx={{
            gap: 2,
            pt: 1,
          }}
        >
          {receipt && (
            <Alert severity={receipt.runtime === "failed" ? "warning" : "info"}>
              {receipt.runtime === "failed"
                ? t("credentialSavedProviderReloadFailed")
                : t("credentialSavedActivationIsPending")}
            </Alert>
          )}
          {description && (
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
              }}
            >
              {description}
            </Typography>
          )}
          {setup && <CredentialSetupGuide setup={setup} defaultExpanded />}
          <TextField
            label={title}
            type={showValue ? "text" : "password"}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            disabled={mutation.isPending || !!receipt}
            error={!!error}
            helperText={error}
            autoComplete="new-password"
            slotProps={{
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <IconButton
                      aria-label={t("showValue")}
                      aria-pressed={showValue}
                      onClick={() => setShowValue((v) => !v)}
                      edge="end"
                      size="small"
                    >
                      {showValue ? (
                        <VisibilityOffIcon fontSize="small" />
                      ) : (
                        <VisibilityIcon fontSize="small" />
                      )}
                    </IconButton>
                  </InputAdornment>
                ),
              },
            }}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={handleClose} disabled={mutation.isPending}>
          {receipt ? tCommon("done") : tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          onClick={handleSave}
          disabled={mutation.isPending || !value.trim() || !draft.current?.revision || !!receipt}
          startIcon={mutation.isPending ? <CircularProgress size={14} /> : undefined}
        >
          {t("saveCredential")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
