"use client";

import DeleteIcon from "@mui/icons-material/Delete";
import RefreshIcon from "@mui/icons-material/Refresh";
import RestoreIcon from "@mui/icons-material/Restore";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControl from "@mui/material/FormControl";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { AdminServiceBackup } from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { type AdminFormatters, useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { serviceAdminQueries, serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationKey, useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useActivityClient } from "../activity/activityQueries";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useAdminToast } from "../shared/AdminToast";
import { TableEmptyState } from "../shared/TableEmptyState";
import { TableSearchField, TableToolbar } from "../shared/TableToolbar";
import { useClientPagination, useTextFilter } from "../shared/tableHooks";
import { BackupPruneControls } from "./BackupPruneControls";
import { BackupRestoreDialog } from "./BackupRestoreDialog";
import { BackupScheduleSettings } from "./BackupScheduleSettings";
import { BACKUP_STATUS_REFETCH_MS, BackupStatusStrip, useBackupStatus } from "./BackupStatusStrip";

const COLUMNS = 9;

function isExpired(backup: AdminServiceBackup): boolean {
  return !!backup.expiresAt && Date.parse(backup.expiresAt) < Date.now();
}

type RestoreTestCheck = NonNullable<NonNullable<AdminServiceBackup["checks"]>["restoreTest"]>;

function restoreTestResult(check: RestoreTestCheck): "skipped" | "passed" | "failed" {
  if (check.skipped) return "skipped";
  return check.ok ? "passed" : "failed";
}

function BackupChecks({ backup, format }: { backup: AdminServiceBackup; format: AdminFormatters }) {
  const t = useTranslations("adminServices");
  const integrity = backup.checks?.integrity ?? null;
  const restoreTest = backup.checks?.restoreTest ?? null;
  return (
    <>
      <Typography
        variant="body2"
        sx={{ color: integrity && !integrity.ok ? "error.main" : undefined }}
      >
        {integrity
          ? integrity.ok
            ? t("backupsPage.table.integrityOk", { at: format.dateTime(integrity.at) })
            : t("backupsPage.table.integrityFailed", { at: format.dateTime(integrity.at) })
          : t("backupsPage.table.notChecked")}
      </Typography>
      {restoreTest && (
        <Typography
          variant="caption"
          sx={{ display: "block", color: restoreTest.ok ? "text.secondary" : "error.main" }}
        >
          {t("backupsPage.table.restoreTest", {
            result: restoreTestResult(restoreTest),
            at: format.dateTime(restoreTest.at),
          })}
        </Typography>
      )}
    </>
  );
}

export function BackupsPage() {
  const { apiUrl } = useActivityClient();
  return <BackupsView key={apiUrl} />;
}
function BackupsView() {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const tCommon = useTranslations("common");
  const { client, apiUrl } = useActivityClient();
  const queryClient = useQueryClient();
  const register = useServiceJobRegistration();
  const showToast = useAdminToast();
  const [lastAcceptedJobId, setLastAcceptedJobId] = useState<string | null>(null);
  const createIntent = useAdminMutationKey(client),
    deleteIntent = useAdminMutationKey(client);

  const [createName, setCreateName] = useState("");
  const [restoreTarget, setRestoreTarget] = useState<AdminServiceBackup | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminServiceBackup | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "valid" | "corrupt">("all");

  const [dialogGeneration, setDialogGeneration] = useState(0);
  const createOwner = useAdminMutationOwner(client, createName);
  const deleteOwner = useAdminMutationOwner(
    client,
    JSON.stringify([dialogGeneration, deleteTarget?.name]),
  );
  const backupsQuery = serviceAdminQueries(client, apiUrl).backups();
  const { data, isLoading, isError, isFetching } = useQuery({
    ...backupsQuery,
    refetchInterval: BACKUP_STATUS_REFETCH_MS,
  });
  const status = useBackupStatus();
  const inventoryUnavailable = status.data?.inventoryAvailable === false;
  const createMutation = useMutation({
    retry: false,
    mutationFn: async (name: string) => {
      const execution = createOwner;
      const effect = { kind: "backups" } as const;
      const key = createIntent.forIntent(name.trim());
      try {
        const result = await serviceOrThrow(
          sdk.createAdminServiceBackup(
            { "idempotency-key": key },
            { name: name.trim() || undefined },
            { client },
          ),
        );
        register({ client, apiUrl, jobId: result.jobId, effect });
        if (execution.active) setLastAcceptedJobId(result.jobId);
        if (execution.active) {
          showToast(t("backupCreateQueued", { jobId: result.jobId }));
          setCreateName("");
        }
        createIntent.complete(key);
      } catch (error) {
        if (execution.active) showToast(adminErrorText(error, t("backupCreateFailed")), "error");
        throw error;
      }
    },
  });
  const deleteMutation = useMutation({
    retry: false,
    mutationFn: async (name: string) => {
      const execution = deleteOwner;
      const effect = { kind: "backups" } as const;
      const key = deleteIntent.forIntent(JSON.stringify([dialogGeneration, name]));
      try {
        const result = await serviceOrThrow(
          sdk.deleteAdminServiceBackup(name, { "idempotency-key": key }, undefined, { client }),
        );
        register({ client, apiUrl, jobId: result.jobId, effect });
        if (execution.active) setLastAcceptedJobId(result.jobId);
        if (execution.active) {
          showToast(t("deleteQueued", { name, jobId: result.jobId }));
          setDeleteTarget(null);
        }
        deleteIntent.complete(key);
      } catch (error) {
        if (execution.active) {
          const message = adminErrorText(error, t("deleteFailed"));
          setDeleteError(message);
          showToast(message, "error");
        }
        throw error;
      }
    },
  });

  const sortedBackups = [...(data?.backups ?? [])].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const { query, setQuery, filtered: searched } = useTextFilter(sortedBackups, (b) => b.name);
  const filtered = useMemo(
    () =>
      searched.filter(
        (b) => statusFilter === "all" || (statusFilter === "corrupt" ? !!b.corrupt : !b.corrupt),
      ),
    [searched, statusFilter],
  );
  const { paged, paginationProps } = useClientPagination(filtered);
  const importLeftovers = data?.importLeftovers ?? [];

  return (
    <Stack
      sx={{
        gap: 2,
      }}
    >
      <AdminPageHeader
        title={t("backups")}
        subtitle={t("createRestoreAndDeleteService")}
        actions={
          <Tooltip title={t("refresh")}>
            <span>
              <IconButton
                onClick={() => queryClient.invalidateQueries({ queryKey: backupsQuery.queryKey })}
                disabled={isFetching || isLoading}
              >
                <RefreshIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        }
      />
      <BackupStatusStrip />
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={1.5}
          sx={{
            alignItems: { sm: "center" },
          }}
        >
          <TextField
            label={t("backupNameOptional")}
            size="small"
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
            placeholder={t("backupLabelExample")}
            sx={{ minWidth: { xs: "100%", sm: 320 } }}
          />
          <Button
            variant="contained"
            size="small"
            onClick={() => createMutation.mutate(createName)}
            disabled={createMutation.isPending}
          >
            {createMutation.isPending ? t("queueing") : t("createBackup")}
          </Button>
          <Button
            component={Link}
            href={
              lastAcceptedJobId
                ? adminJobHref({ id: lastAcceptedJobId, source: "application" })
                : "/admin/activity"
            }
            size="small"
            variant="outlined"
          >
            {t("openActivityLink")}
          </Button>
        </Stack>
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            mt: 1,
            display: "block",
          }}
        >
          {t("allowedLettersNumbersDotDash")}
        </Typography>
      </Paper>
      {data && <Typography variant="caption">{t("backupStorage", { path: data.root })}</Typography>}
      <BackupPruneControls />
      {isLoading && (
        <Box
          sx={{
            py: 6,
            display: "flex",
            justifyContent: "center",
          }}
        >
          <CircularProgress />
        </Box>
      )}
      {isError && !inventoryUnavailable && (
        <Alert severity="error">{t("failedToLoadBackups")}</Alert>
      )}
      {!!data?.warnings.length && (
        <Alert severity="warning">
          {data.warnings.map((warning) => (
            <Typography key={warning} variant="body2">
              {warning}
            </Typography>
          ))}
        </Alert>
      )}
      {!isLoading && !isError && (
        <AdminTableSurface
          toolbar={
            sortedBackups.length > 0 ? (
              <TableToolbar>
                <TableSearchField
                  value={query}
                  onChange={setQuery}
                  placeholder={t("searchBackupsByName")}
                />
                <FormControl size="small" sx={{ minWidth: 150 }}>
                  <Select
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
                  >
                    <MenuItem value="all">{t("allBackups")}</MenuItem>
                    <MenuItem value="valid">{t("valid")}</MenuItem>
                    <MenuItem value="corrupt">{t("corrupt")}</MenuItem>
                  </Select>
                </FormControl>
              </TableToolbar>
            ) : undefined
          }
          pagination={<AdminTablePagination {...paginationProps} />}
        >
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>{t("name")}</TableCell>
                  <TableCell>{t("created")}</TableCell>
                  <TableCell>{t("backupsPage.table.purpose")}</TableCell>
                  <TableCell>{t("backupsPage.table.scope")}</TableCell>
                  <TableCell>{t("size")}</TableCell>
                  <TableCell>{t("release")}</TableCell>
                  <TableCell>{t("backupsPage.table.checks")}</TableCell>
                  <TableCell>{t("backupsPage.table.expires")}</TableCell>
                  <TableCell align="right">{t("actions")}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {filtered.length === 0 ? (
                  <TableEmptyState
                    colSpan={COLUMNS}
                    message={
                      sortedBackups.length === 0
                        ? t("noBackupsFoundYet")
                        : t("noBackupsMatchYourSearch")
                    }
                  />
                ) : (
                  paged.map((backup) => {
                    const expired = isExpired(backup);
                    const unsafe = backup.corruptReason === "unsafe_entry";
                    return (
                      <TableRow key={backup.name} hover>
                        <TableCell>
                          <Stack
                            direction="row"
                            sx={{
                              alignItems: "center",
                              gap: 1,
                              flexWrap: "wrap",
                            }}
                          >
                            <Typography
                              variant="body2"
                              sx={{
                                fontFamily: "monospace",
                                fontWeight: 600,
                              }}
                            >
                              {backup.name}
                            </Typography>
                            {backup.corrupt && (
                              <Chip
                                label={t("corruptChip")}
                                size="small"
                                color="warning"
                                variant="outlined"
                              />
                            )}
                            {!backup.corrupt && backup.restorable === false && (
                              <Tooltip title={t("backupsPage.table.notFullyRestorableHelp")}>
                                <Chip
                                  label={t("backupsPage.table.notFullyRestorable")}
                                  size="small"
                                  variant="outlined"
                                />
                              </Tooltip>
                            )}
                          </Stack>
                        </TableCell>
                        <TableCell>{format.dateTime(backup.createdAt)}</TableCell>
                        {backup.corrupt ? (
                          <TableCell colSpan={2}>
                            <Typography variant="body2" sx={{ color: "warning.main" }}>
                              {t("backupsPage.table.corruptReason", {
                                reason: backup.corruptReason ?? "",
                              })}
                            </Typography>
                            <Typography
                              variant="caption"
                              sx={{ display: "block", color: "text.secondary" }}
                            >
                              {t("backupsPage.table.corruptReasonHelp", {
                                reason: backup.corruptReason ?? "",
                              })}
                            </Typography>
                          </TableCell>
                        ) : (
                          <>
                            <TableCell>
                              {t("backupsPage.table.purposeValue", {
                                purpose: (backup.purpose ?? "manual").replaceAll("-", "_"),
                              })}
                            </TableCell>
                            <TableCell>
                              {backup.scope
                                ? t("backupsPage.table.scopeValue", { scope: backup.scope })
                                : "—"}
                              <Typography
                                variant="caption"
                                sx={{ display: "block", color: "text.secondary" }}
                              >
                                {t("backupsPage.table.componentCounts", {
                                  services: backup.serviceCount,
                                  volumes: backup.volumeCount,
                                })}
                              </Typography>
                            </TableCell>
                          </>
                        )}
                        <TableCell>
                          {backup.corrupt ? "—" : format.bytes(backup.totalBytes)}
                        </TableCell>
                        <TableCell>{backup.corrupt ? "—" : (backup.release ?? "—")}</TableCell>
                        <TableCell>
                          {backup.corrupt ? "—" : <BackupChecks backup={backup} format={format} />}
                        </TableCell>
                        <TableCell>
                          {backup.expiresAt
                            ? expired
                              ? t("backupsPage.table.expired")
                              : format.dateTime(backup.expiresAt)
                            : "—"}
                        </TableCell>
                        <TableCell align="right">
                          <Stack
                            direction="row"
                            spacing={0.5}
                            sx={{
                              justifyContent: "flex-end",
                            }}
                          >
                            <Tooltip
                              title={
                                backup.corrupt
                                  ? t("corruptBackupCannotBeRestored")
                                  : expired
                                    ? t("expiredBackupCannotBeRestored")
                                    : t("restoreBackup")
                              }
                            >
                              <span>
                                <IconButton
                                  size="small"
                                  color="primary"
                                  aria-label={t("restoreBackup")}
                                  onClick={() => {
                                    setDialogGeneration((n) => n + 1);
                                    setRestoreTarget(backup);
                                  }}
                                  disabled={backup.corrupt || expired}
                                >
                                  <RestoreIcon fontSize="small" />
                                </IconButton>
                              </span>
                            </Tooltip>
                            <Tooltip
                              title={
                                unsafe
                                  ? t("backupsPage.table.unsafeDeleteRefused")
                                  : t("deleteBackup")
                              }
                            >
                              <span>
                                <IconButton
                                  size="small"
                                  color="error"
                                  aria-label={t("deleteBackup")}
                                  disabled={unsafe}
                                  onClick={() => {
                                    deleteMutation.reset();
                                    setDeleteError(null);
                                    setDialogGeneration((n) => n + 1);
                                    setDeleteTarget(backup);
                                  }}
                                >
                                  <DeleteIcon fontSize="small" />
                                </IconButton>
                              </span>
                            </Tooltip>
                          </Stack>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </AdminTableSurface>
      )}
      {importLeftovers.length > 0 && (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("backupsPage.table.importLeftovers", {
            count: importLeftovers.length,
            names: importLeftovers.join(", "),
          })}
        </Typography>
      )}
      {restoreTarget && (
        <BackupRestoreDialog
          key={dialogGeneration}
          backup={restoreTarget}
          open
          onClose={() => setRestoreTarget(null)}
        />
      )}
      <Dialog open={!!deleteTarget} onClose={() => setDeleteTarget(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{t("deleteBackupTitle")}</DialogTitle>
        <DialogContent>
          <Alert severity="error" variant="outlined" sx={{ mb: 1.5 }}>
            {t("thisCannotBeUndone")}
          </Alert>
          <Typography variant="body2">
            {t.rich("deleteBackupName", {
              name: deleteTarget?.name ?? "",
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </Typography>
          {deleteError && (
            <Alert severity="error" sx={{ mt: 1.5 }}>
              {deleteError}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteTarget(null)} disabled={deleteMutation.isPending}>
            {tCommon("cancel")}
          </Button>
          <Button
            color="error"
            variant="contained"
            disabled={deleteMutation.isPending || !deleteTarget}
            onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.name)}
          >
            {deleteMutation.isPending ? t("queueing") : t("delete")}
          </Button>
        </DialogActions>
      </Dialog>
      <BackupScheduleSettings />
    </Stack>
  );
}
