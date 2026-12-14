"use client";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import { useMutation } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { AdminDisplayError } from "@/lib/admin/adminRequestError";
import { BACKUP_RETENTION_HREF, focusBackupRetention } from "@/lib/admin/backupRetentionLink";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useActivityClient } from "../activity/activityQueries";
import { useAdminToast } from "../shared/AdminToast";

type Preview = Extract<
  Awaited<ReturnType<typeof sdk.previewAdminBackupPrune>>,
  { status: 200 }
>["data"];
export function BackupPruneControls() {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const tCommon = useTranslations("common");
  const { client, apiUrl } = useActivityClient(),
    owner = useAdminMutationOwner(client),
    register = useServiceJobRegistration(),
    showToast = useAdminToast();
  const [intent, setIntent] = useState<{ preview: Preview; idempotencyKey: string } | null>(null),
    [confirmation, setConfirmation] = useState("");
  const [, tick] = useState(0);
  const expiresAt = intent?.preview.proof.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(
      () => tick((value) => value + 1),
      Math.max(0, Date.parse(expiresAt) - Date.now() + 1),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const previewMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const execution = owner;
      const preview = sdk.unwrapAdminResponse(await sdk.previewAdminBackupPrune({ client }));
      if (execution.active) {
        setIntent({ preview, idempotencyKey: crypto.randomUUID() });
        setConfirmation("");
      }
    },
  });
  const pruneMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!intent || Date.parse(intent.preview.proof.expiresAt) <= Date.now())
        throw new AdminDisplayError(t("previewExpiredRequestAFresh"));
      const execution = owner;
      const result = sdk.unwrapAdminResponse(
        await sdk.pruneAdminServiceBackups(
          { proof: intent.preview.proof, confirmation: "PRUNE EXPIRED BACKUPS" },
          { "idempotency-key": intent.idempotencyKey },
          { client },
        ),
      );
      register({ client, apiUrl, jobId: result.jobId, effect: { kind: "backups" } });
      if (execution.active) {
        setIntent(null);
        showToast(t("backupPruneQueued", { jobId: result.jobId }));
      }
    },
  });
  const expired = !!expiresAt && Date.parse(expiresAt) <= Date.now();
  return (
    <Stack sx={{ gap: 1 }}>
      <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
        <Button
          variant="outlined"
          disabled={previewMutation.isPending || pruneMutation.isPending}
          onClick={() => {
            pruneMutation.reset();
            previewMutation.mutate();
          }}
        >
          {t("previewExpiredBackups")}
        </Button>
        <Button
          component={Link}
          href={BACKUP_RETENTION_HREF}
          scroll={false}
          onNavigate={focusBackupRetention}
        >
          {t("viewBackupRetentionPolicy")}
        </Button>
      </Stack>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t("aLongerPolicyAppliesTo")}
      </Typography>
      {previewMutation.isError && (
        <Alert severity="error">{t("backupPreviewIsUnavailableRetry")}</Alert>
      )}
      <Dialog
        open={intent !== null}
        onClose={pruneMutation.isPending ? undefined : () => setIntent(null)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>{t("pruneExpiredBackups")}</DialogTitle>
        <DialogContent>
          <Stack sx={{ gap: 2, pt: 1 }}>
            <Typography>
              {t("retentionPolicy", {
                days: intent?.preview.retentionDays ?? 0,
              })}
            </Typography>
            <Typography>
              {t("pruneSummary", {
                eligible: intent?.preview.candidates.length ?? 0,
                size: format.bytes(
                  intent?.preview.candidates.reduce((sum, item) => sum + item.totalBytes, 0) ?? 0,
                ),
                retained: intent?.preview.retainedCount ?? 0,
              })}
            </Typography>
            <Stack sx={{ maxHeight: 240, overflowY: "auto" }}>
              {intent?.preview.candidates.map((entry) => (
                <Typography key={entry.backupId} variant="body2">
                  {entry.corrupt
                    ? t("pruneCandidateUnreadable", { backupId: entry.backupId })
                    : entry.backupId}
                </Typography>
              ))}
            </Stack>
            {!!intent?.preview.corruptBackups.length && (
              <Alert severity="warning">
                {t("unreadableExpiryMetadata", {
                  backups: intent.preview.corruptBackups.join(", "),
                })}
              </Alert>
            )}
            {expired && <Alert severity="warning">{t("previewExpiredCancelAndRequest")}</Alert>}
            {pruneMutation.isError && (
              <Alert severity="error">{t("pruneRequestFailedInspectActivity")}</Alert>
            )}
            <TextField
              label={t("confirmation")}
              helperText={t("typePruneExpiredBackups")}
              value={confirmation}
              disabled={pruneMutation.isPending}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={pruneMutation.isPending} onClick={() => setIntent(null)}>
            {tCommon("cancel")}
          </Button>
          <Button
            color="error"
            disabled={
              pruneMutation.isPending ||
              expired ||
              !intent?.preview.candidates.length ||
              confirmation !== "PRUNE EXPIRED BACKUPS"
            }
            onClick={() => pruneMutation.mutate()}
          >
            {t("pruneBackups")}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
