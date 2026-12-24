"use client";

import DeleteIcon from "@mui/icons-material/Delete";
import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";

import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { AdminBackupStatus, AdminServiceBackups } from "@openmapx/core/api-contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { serviceAdminQueries, serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useAdminToast } from "../shared/AdminToast";

/** The built-in target an instance without one is pointed to. */
const S3_TARGET_ID = "backup-target-s3";

type TargetStatus = NonNullable<AdminBackupStatus["target"]>;
type TargetCopy = NonNullable<AdminServiceBackups["target"]>["copies"][number];

/** The lifecycle rule the bucket needs, as the provider's console asks for it. */
function ExpiryRule({ target }: { target: TargetStatus }) {
  const t = useTranslations("adminServices");
  return (
    <Typography
      component="code"
      variant="body2"
      sx={{ display: "block", mt: 0.5, fontFamily: "monospace", overflowWrap: "anywhere" }}
    >
      {t("backupsPage.target.rule", {
        days:
          target.expiryDays === null
            ? t("backupsPage.target.ruleDaysUnknown")
            : String(target.expiryDays),
        prefix: target.prefix ? target.prefix : t("backupsPage.target.rulePrefixRoot"),
      })}
    </Typography>
  );
}

function ExpiryRuleState({ target }: { target: TargetStatus }) {
  const t = useTranslations("adminServices");
  if (target.refusal !== null)
    return (
      <Alert severity="error">
        <AlertTitle>{t("backupsPage.target.refusedTitle")}</AlertTitle>
        <Typography variant="body2">
          {t("backupsPage.target.refused", { detail: target.refusal })}
        </Typography>
        <Typography variant="body2" sx={{ mt: 1 }}>
          {t("backupsPage.target.ruleNeeded")}
        </Typography>
        <ExpiryRule target={target} />
      </Alert>
    );
  if (target.state !== "listed") return null;
  if (target.lifecycleRule === "present")
    return (
      <Box>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("backupsPage.target.ruleChecked")}
        </Typography>
        <ExpiryRule target={target} />
      </Box>
    );
  return (
    <Alert severity="warning">
      <Typography variant="body2">{t("backupsPage.target.ruleUnchecked")}</Typography>
      <ExpiryRule target={target} />
    </Alert>
  );
}

function TargetCopyItem({
  copy,
  onDelete,
  disabled,
}: {
  copy: TargetCopy;
  onDelete: (copy: TargetCopy) => void;
  disabled: boolean;
}) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const encrypted = copy.encrypted ? "yes" : "no";
  return (
    <Box
      component="li"
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1,
        py: 0.75,
        borderBottom: "1px solid",
        borderColor: "divider",
        "&:last-child": { borderBottom: 0 },
      }}
    >
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography
          variant="body2"
          sx={{ fontFamily: "monospace", fontWeight: 600, overflowWrap: "anywhere" }}
        >
          {copy.name}
        </Typography>
        <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
          {t("backupsPage.target.copyFacts", {
            created: format.dateTime(copy.createdAt),
            expires: format.dateTime(copy.expiresAt),
            size: format.bytes(copy.sizeBytes),
            encrypted,
          })}
        </Typography>
      </Box>
      <Tooltip title={t("backupsPage.target.deleteCopy")}>
        <span>
          <IconButton
            size="small"
            color="error"
            aria-label={t("backupsPage.target.deleteCopyNamed", { name: copy.name })}
            disabled={disabled}
            onClick={() => onDelete(copy)}
          >
            <DeleteIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
    </Box>
  );
}

function OnlyOnTarget({
  copies,
  onDelete,
  disabled,
}: {
  copies: TargetCopy[];
  onDelete: (copy: TargetCopy) => void;
  disabled: boolean;
}) {
  const t = useTranslations("adminServices");
  if (copies.length === 0) return null;
  return (
    <Box>
      <Typography component="h3" variant="subtitle2">
        {t("backupsPage.target.onlyOnTarget")}
      </Typography>
      <Box component="ul" sx={{ listStyle: "none", m: 0, p: 0 }}>
        {copies.map((copy) => (
          <TargetCopyItem key={copy.name} copy={copy} onDelete={onDelete} disabled={disabled} />
        ))}
      </Box>
    </Box>
  );
}

/**
 * The off-host target on the Backups page: where copies go, the bucket's
 * expiry rule and whether the last check found it, the warnings about
 * failed copies, removed keys and unreadable sidecars,
 * the copies that exist only on the target, and deleting this instance's
 * copies there. Without a target it points to the S3 target's settings.
 */
export function BackupTargetSection({
  status,
  listing,
  matchedNames,
}: {
  status: AdminBackupStatus | undefined;
  listing: AdminServiceBackups["target"] | undefined;
  matchedNames: ReadonlySet<string>;
}) {
  const t = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const format = useAdminFormat();
  const { client, apiUrl } = useActivityClient();
  const queryClient = useQueryClient();
  const showToast = useAdminToast();
  const [doomed, setDoomed] = useState<TargetCopy[] | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const owner = useAdminMutationOwner(client, String(generation));
  const target = status?.target ?? null;
  const copies = listing?.copies ?? [];

  const deleteMutation = useMutation({
    retry: false,
    mutationFn: async (selection: TargetCopy[]) => {
      const execution = owner;
      let deleted = 0;
      try {
        for (const copy of selection) {
          await serviceOrThrow(sdk.deleteAdminServiceBackupCopy(copy.name, { client }));
          deleted += 1;
        }
        if (execution.active) {
          showToast(t("backupsPage.target.deleted", { count: deleted }));
          setDoomed(null);
        }
      } catch (error) {
        if (execution.active) {
          const message = adminErrorText(error, t("backupsPage.target.deleteFailed"));
          setDeleteError(t("backupsPage.target.deletedPartly", { count: deleted, error: message }));
        }
        throw error;
      } finally {
        const queries = serviceAdminQueries(client, apiUrl);
        void queryClient.invalidateQueries({ queryKey: queries.backups().queryKey });
        void queryClient.invalidateQueries({ queryKey: queries.backupStatus().queryKey });
      }
    },
  });
  const ask = (selection: TargetCopy[]) => {
    deleteMutation.reset();
    setDeleteError(null);
    setGeneration((value) => value + 1);
    setDoomed(selection);
  };

  if (!status) return null;
  return (
    <Box
      id="backup-target"
      component="section"
      aria-labelledby="backup-target-title"
      sx={{
        pt: 2,
        borderTop: 1,
        borderColor: "divider",
        scrollMarginTop: 80,
        overflowWrap: "anywhere",
      }}
    >
      <Stack sx={{ gap: 1.5 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          sx={{ gap: 1, alignItems: { sm: "center" }, justifyContent: "space-between" }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography id="backup-target-title" component="h2" variant="subtitle1">
              {t("backupsPage.target.title")}
            </Typography>
            <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
              {target
                ? t("backupsPage.target.copiesTo", { label: target.label })
                : t("backupsPage.copy.noTarget")}
            </Typography>
          </Box>
          <Button
            component={Link}
            href={`/admin/integrations/${target?.id ?? S3_TARGET_ID}`}
            size="small"
            variant="outlined"
            sx={{ flexShrink: 0, alignSelf: { xs: "flex-start", sm: "center" } }}
          >
            {target ? t("backupsPage.target.settings") : t("backupsPage.target.setup")}
          </Button>
        </Stack>
        {target && (
          <>
            {target.state === "pending" && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {t("backupsPage.target.pending")}
              </Typography>
            )}
            {target.state === "failed" && (
              <Alert severity="error">
                {t("backupsPage.target.listFailed", { error: target.error ?? "" })}
              </Alert>
            )}
            {target.state === "listed" && (
              <Typography variant="body2">
                {t("backupsPage.target.copies", { count: target.copyCount ?? 0 })}
              </Typography>
            )}
            <ExpiryRuleState target={target} />
            {target.lastCopy?.outcome === "failed" && (
              <Alert
                severity="error"
                action={
                  <Button
                    component={Link}
                    href={adminJobHref({ id: target.lastCopy.jobId, source: "application" })}
                    color="inherit"
                    size="small"
                  >
                    {t("backupsPage.status.openJob")}
                  </Button>
                }
              >
                {t("backupsPage.target.lastCopyFailed", {
                  name: target.lastCopy.name ?? "",
                  at: format.dateTime(target.lastCopy.at),
                  error: target.lastCopy.error ?? "",
                })}
              </Alert>
            )}
            {target.lastRetention && !target.lastRetention.ok && (
              <Alert severity="warning">
                {t("backupsPage.target.retentionFailed", {
                  at: format.dateTime(target.lastRetention.at),
                  error: target.lastRetention.error ?? "",
                })}
              </Alert>
            )}
            {target.copiesNeedingRemovedKey && (
              <Alert severity="info">
                {t("backupsPage.target.removedKey", {
                  count: target.copiesNeedingRemovedKey.count,
                  until: format.dateTime(target.copiesNeedingRemovedKey.until),
                })}
              </Alert>
            )}
            {target.unreadable.length > 0 && (
              <Alert severity="warning">
                <Typography variant="body2">
                  {t("backupsPage.target.unreadable", { count: target.unreadable.length })}
                </Typography>
                <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5 }}>
                  {target.unreadable.map((entry) => (
                    <Typography
                      component="li"
                      variant="body2"
                      key={entry.object}
                      sx={{ overflowWrap: "anywhere" }}
                    >
                      {t("backupsPage.target.unreadableItem", {
                        object: entry.object,
                        detail: entry.reason,
                      })}
                    </Typography>
                  ))}
                </Box>
              </Alert>
            )}
            <OnlyOnTarget
              copies={copies.filter((copy) => !matchedNames.has(copy.name))}
              disabled={deleteMutation.isPending}
              onDelete={(copy) => ask([copy])}
            />
            {copies.length > 0 && (
              <Box>
                <Button
                  size="small"
                  color="error"
                  variant="outlined"
                  disabled={deleteMutation.isPending}
                  onClick={() => ask(copies)}
                >
                  {t("backupsPage.target.deleteAll")}
                </Button>
              </Box>
            )}
          </>
        )}
      </Stack>
      <Dialog
        open={doomed !== null}
        onClose={() => setDoomed(null)}
        busy={deleteMutation.isPending}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>{t("backupsPage.target.deleteTitle")}</DialogTitle>
        <DialogContent>
          <Alert severity="error" variant="outlined" sx={{ mb: 1.5 }}>
            {t("thisCannotBeUndone")}
          </Alert>
          <Typography variant="body2">
            {doomed?.length === 1
              ? t.rich("backupsPage.target.deleteOne", {
                  name: doomed[0]?.name ?? "",
                  label: target?.label ?? "",
                  strong: (chunks) => <strong>{chunks}</strong>,
                })
              : t("backupsPage.target.deleteMany", {
                  count: doomed?.length ?? 0,
                  label: target?.label ?? "",
                })}
          </Typography>
          {deleteError && (
            <Alert severity="error" sx={{ mt: 1.5 }}>
              {deleteError}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button autoFocus onClick={() => setDoomed(null)} disabled={deleteMutation.isPending}>
            {tCommon("cancel")}
          </Button>
          <Button
            color="error"
            variant="contained"
            disabled={deleteMutation.isPending || !doomed}
            onClick={() => doomed && deleteMutation.mutate(doomed)}
          >
            {t("delete")}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

/** A small chip naming where a backup is kept. */
export function BackupLocationChips({ locations }: { locations: readonly string[] }) {
  const t = useTranslations("adminServices");
  return (
    <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap" }}>
      {locations.map((location) => (
        <Chip
          key={location}
          size="small"
          variant="outlined"
          color={location === "target" ? "primary" : "default"}
          label={t("backupsPage.table.location", { location })}
        />
      ))}
    </Stack>
  );
}
