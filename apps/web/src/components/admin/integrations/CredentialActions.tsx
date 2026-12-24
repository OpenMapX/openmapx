"use client";
import DeleteIcon from "@mui/icons-material/Delete";
import LockIcon from "@mui/icons-material/Lock";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { AdminIntegrationCredential } from "@openmapx/core/api-contracts";
import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { hasVaultCredential, useIntegrationAdmin } from "@/lib/admin/integrationAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useAdminToast } from "../shared/AdminToast";
import { useConfigSourceLabel } from "../shared/configSourceLabel";
import { ExtensionManagedNote, isExtensionManaged } from "../shared/ExtensionManaged";

export const SOURCE_COLOR: Record<
  string,
  "default" | "primary" | "secondary" | "success" | "info"
> = {
  default: "default",
  database: "primary",
  vault: "info",
  "config.json": "secondary",
  env: "success",
};

export function CredentialSource({ cred }: { cred: AdminIntegrationCredential }) {
  const t = useTranslations("adminIntegrations");
  const { source } = cred;
  const sourceLabel = useConfigSourceLabel();
  return (
    <>
      <Chip
        label={sourceLabel(source)}
        icon={source === "vault" ? <LockIcon /> : undefined}
        color={source === "missing" ? "error" : SOURCE_COLOR[source]}
        variant="outlined"
      />
      {isExtensionManaged(cred.source, cred.ownership) ? (
        <ExtensionManagedNote />
      ) : (
        (cred.ownership?.writable === false || ["env", "config.json"].includes(cred.source)) && (
          <Typography variant="caption" sx={{ display: "block" }}>
            {cred.ownership?.envVar
              ? t("hostControlledByVariable", { envVar: cred.ownership.envVar })
              : t("hostControlledRemoveOverride")}
          </Typography>
        )
      )}
    </>
  );
}

export function CredentialActions({
  cred,
  integrationId,
  revision,
  configured,
  onEdit,
}: {
  cred: AdminIntegrationCredential;
  integrationId: string;
  revision: string | null | undefined;
  configured: boolean;
  onEdit: () => void;
}) {
  const t = useTranslations("adminIntegrations");
  const admin = useIntegrationAdmin();
  const owner = useAdminMutationOwner(admin.client, integrationId);
  const showToast = useAdminToast();
  const [confirm, setConfirm] = useState(false);
  const locked =
    !revision ||
    cred.ownership?.writable === false ||
    isExtensionManaged(cred.source, cred.ownership) ||
    ["env", "config.json"].includes(cred.source);
  const stored = hasVaultCredential(cred);
  const remove = useMutation({
    mutationKey: ["integration-credential-delete", admin.apiUrl, integrationId],
    retry: false,
    mutationFn: async (expectedRevision: string) => {
      const result = await admin.deleteCredential(integrationId, cred.key, expectedRevision);
      void admin.refresh();
      if (owner.active) {
        setConfirm(false);
        showToast(
          result.runtime === "applied"
            ? t("credentialKeyDeletedAndActive", { key: cred.key })
            : t("credentialRemovalSavedProviderActivation"),
          result.runtime === "applied" ? "success" : "info",
        );
      }
    },
  });
  return (
    <Stack direction="row" sx={{ justifyContent: "flex-end", gap: 0.5 }}>
      <Button
        variant="outlined"
        onClick={onEdit}
        disabled={!configured || locked || remove.isPending}
      >
        {stored ? t("rotate") : t("set")}
      </Button>
      {stored && (
        <Tooltip title={t("deleteFromVault")}>
          <IconButton
            color="error"
            aria-label={t("deleteFromVault")}
            disabled={locked || remove.isPending}
            onClick={() => {
              remove.reset();
              setConfirm(true);
            }}
          >
            <DeleteIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
      <ConfirmDialog
        open={confirm}
        title={t("deleteFromVault")}
        message={t("confirmCredentialRemoval", { integration: integrationId, key: cred.key })}
        confirmLabel={t("deleteFromVault")}
        confirmColor="error"
        loading={remove.isPending}
        error={remove.isError ? t("failedToDeleteKey", { key: cred.key }) : null}
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          if (!locked && stored && revision) remove.mutate(revision);
        }}
      />
    </Stack>
  );
}
