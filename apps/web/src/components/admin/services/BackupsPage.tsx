"use client";

import CloudUploadIcon from "@mui/icons-material/CloudUpload";
import DownloadIcon from "@mui/icons-material/Download";
import RefreshIcon from "@mui/icons-material/Refresh";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import FormControl from "@mui/material/FormControl";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import { type Theme, useTheme } from "@mui/material/styles";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { ApiNativeDownloadUnavailableError } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { AdminBackupLocation, AdminServiceBackup } from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useMemo, useState } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { navigateAdminDocument } from "@/lib/admin/adminDocumentExit";
import { type AdminFormatters, useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { serviceAdminQueries, serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationKey } from "@/lib/admin/useAdminMutationOwner";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { useOpensAttachments } from "@/lib/mobile/useOpensAttachments";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useAdminToast } from "../shared/AdminToast";
import { TableEmptyState } from "../shared/TableEmptyState";
import { TableSearchField, TableToolbar } from "../shared/TableToolbar";
import { useClientPagination, useTextFilter } from "../shared/tableHooks";
import { BackupRestoreDialog } from "./BackupRestoreDialog";
import { BackupScheduleSettings } from "./BackupScheduleSettings";
import {
  BACKUP_STATUS_REFETCH_MS,
  BackupStatusStrip,
  restoreTestOutcome,
  useBackupStatus,
} from "./BackupStatusStrip";
import { BackupLocationChips, BackupTargetSection } from "./BackupTargetSection";

const COLUMNS = 6;

/** Where a backup is kept; an older API lists only the local store. */
function locationsOf(backup: AdminServiceBackup): readonly AdminBackupLocation[] {
  return backup.locations ?? ["local"];
}

function isExpired(backup: AdminServiceBackup): boolean {
  return !!backup.expiresAt && Date.parse(backup.expiresAt) < Date.now();
}

function BackupChecks({ backup, format }: { backup: AdminServiceBackup; format: AdminFormatters }) {
  const t = useTranslations("adminServices");
  const integrity = backup.checks?.integrity ?? null;
  const restoreTest = backup.checks?.restoreTest ?? null;
  const result =
    restoreTest &&
    (restoreTest.skipped === "other" ? "unknownSkip" : restoreTestOutcome(restoreTest));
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
      {restoreTest && result && (
        <Typography
          variant="body2"
          sx={{
            display: "block",
            fontWeight: 600,
            color: restoreTest.ok
              ? "text.primary"
              : restoreTest.skipped
                ? "text.secondary"
                : "error.main",
          }}
        >
          {t("backupsPage.table.restoreTest", {
            result,
            at: format.dateTime(restoreTest.at),
          })}
        </Typography>
      )}
    </>
  );
}

function BackupName({ backup }: { backup: AdminServiceBackup }) {
  const t = useTranslations("adminServices");
  return (
    <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap" }}>
      <Typography
        variant="body2"
        sx={{ fontFamily: "monospace", fontWeight: 600, overflowWrap: "anywhere" }}
      >
        {backup.name}
      </Typography>
      {backup.corrupt && (
        <Chip label={t("corruptChip")} size="small" color="warning" variant="outlined" />
      )}
      {!backup.corrupt && backup.restorable === false && (
        <Tooltip title={t("backupsPage.table.notFullyRestorableHelp")}>
          <Chip
            label={t("backupsPage.table.notFullyRestorable")}
            size="small"
            variant="outlined"
            sx={{
              height: "auto",
              maxWidth: "100%",
              "& .MuiChip-label": { whiteSpace: "normal", py: 0.25 },
            }}
          />
        </Tooltip>
      )}
    </Stack>
  );
}

function BackupCreated({
  backup,
  format,
}: {
  backup: AdminServiceBackup;
  format: AdminFormatters;
}) {
  const t = useTranslations("adminServices");
  return (
    <>
      {format.dateTime(backup.createdAt)}
      {backup.expiresAt && (
        <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
          {isExpired(backup)
            ? t("backupsPage.table.expired")
            : t("backupsPage.table.expiresValue", { at: format.dateTime(backup.expiresAt) })}
        </Typography>
      )}
    </>
  );
}

function BackupCorruptReason({ backup }: { backup: AdminServiceBackup }) {
  const t = useTranslations("adminServices");
  return (
    <>
      <Typography variant="body2" sx={{ color: "var(--mui-palette-Alert-warningColor)" }}>
        {t("backupsPage.table.corruptReason", { reason: backup.corruptReason ?? "" })}
      </Typography>
      <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
        {t("backupsPage.table.corruptReasonHelp", { reason: backup.corruptReason ?? "" })}
      </Typography>
    </>
  );
}

function BackupScope({ backup }: { backup: AdminServiceBackup }) {
  const t = useTranslations("adminServices");
  return (
    <>
      {backup.scope ? t("backupsPage.table.scopeValue", { scope: backup.scope }) : "—"}
      <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
        {t("backupsPage.table.componentCounts", {
          services: backup.serviceCount,
          volumes: backup.volumeCount,
        })}
      </Typography>
    </>
  );
}

function backupPurpose(backup: AdminServiceBackup, t: ReturnType<typeof useTranslations>) {
  return t("backupsPage.table.purposeValue", {
    purpose: (backup.purpose ?? "manual").replaceAll("-", "_"),
  });
}

interface BackupRowActions {
  /** Whether this app can save a backup that the server sends. */
  canDownload: boolean;
  inIphoneApp: boolean;
  /** Only a successful status check can enable encrypted exports. */
  exportReady: boolean;
  /** Whether an off-host target is enabled to copy to. */
  copyTarget: boolean;
  onDownload: (backup: AdminServiceBackup) => void;
  onCopy: (backup: AdminServiceBackup) => void;
  onRestore: (backup: AdminServiceBackup) => void;
}

function BackupActions({
  backup,
  canDownload,
  inIphoneApp,
  exportReady,
  copyTarget,
  onDownload,
  onCopy,
  onRestore,
}: BackupRowActions & { backup: AdminServiceBackup }) {
  const t = useTranslations("adminServices");
  const expired = isExpired(backup);
  function copyBlockedReason() {
    if (!exportReady) return t("backupsPage.status.exportsBlocked");
    if (!copyTarget) return t("backupsPage.copy.noTarget");
    if (backup.corrupt) return t("backupsPage.copy.corrupt");
    if (backup.foreign) return t("backupsPage.copy.foreign");
    if (backup.incompatibleKeys) return t("backupsPage.copy.incompatibleKeys");
    if (locationsOf(backup).includes("target")) return t("backupsPage.copy.copied");
    return null;
  }
  const copyBlocked = copyBlockedReason();
  return (
    <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap", justifyContent: "flex-end" }}>
      <Tooltip
        title={
          backup.corrupt
            ? t("backupsPage.download.corrupt")
            : !exportReady
              ? t("backupsPage.status.exportsBlocked")
              : inIphoneApp
                ? t("backupsPage.download.inApp")
                : t("backupsPage.download.action")
        }
      >
        <span>
          <IconButton
            size="small"
            aria-label={t("backupActionNamed", {
              actionLabel: t("backupsPage.download.action"),
              name: backup.name,
            })}
            onClick={() => onDownload(backup)}
            disabled={backup.corrupt || !exportReady || !canDownload}
          >
            <DownloadIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={copyBlocked ?? t("backupsPage.copy.action")}>
        <span>
          <IconButton
            size="small"
            aria-label={t("backupActionNamed", {
              actionLabel: t("backupsPage.copy.action"),
              name: backup.name,
            })}
            onClick={() => onCopy(backup)}
            disabled={copyBlocked !== null}
          >
            <CloudUploadIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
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
          <Button
            size="small"
            aria-label={t("backupActionNamed", {
              actionLabel: t("restoreBackup"),
              name: backup.name,
            })}
            onClick={() => onRestore(backup)}
            disabled={backup.corrupt || expired}
            sx={{ whiteSpace: "normal", lineHeight: 1.35, overflowWrap: "anywhere", minWidth: 0 }}
          >
            {t("restoreBackup")}
          </Button>
        </span>
      </Tooltip>
    </Stack>
  );
}

const code = (chunks: ReactNode) => <code>{chunks}</code>;

/** Keeps the row actions in view while the rest of a wide row scrolls. */
const STICKY_ACTIONS_SX = {
  position: "sticky",
  right: 0,
  zIndex: 1,
  bgcolor: "background.paper",
  boxShadow: (theme: Theme) => `inset 1px 0 0 ${theme.palette.divider}`,
} as const;

function BackupFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <Typography component="dt" variant="caption" sx={{ color: "text.secondary", pt: 0.25 }}>
        {label}
      </Typography>
      <Typography
        component="dd"
        variant="body2"
        sx={{ m: 0, minWidth: 0, overflowWrap: "anywhere" }}
      >
        {children}
      </Typography>
    </>
  );
}

/** One backup per list item, for screens too narrow for the table. */
function BackupCards({
  backups,
  emptyMessage,
  format,
  actions,
}: {
  backups: AdminServiceBackup[];
  emptyMessage: string;
  format: AdminFormatters;
  actions: BackupRowActions;
}) {
  const t = useTranslations("adminServices");
  if (backups.length === 0)
    return (
      <Typography variant="body2" sx={{ color: "text.secondary", px: 1.5, py: 3 }}>
        {emptyMessage}
      </Typography>
    );
  return (
    <Box component="ul" aria-label={t("backups")} sx={{ listStyle: "none", m: 0, p: 0 }}>
      {backups.map((backup) => (
        <Box
          component="li"
          key={backup.name}
          sx={{
            px: 1.5,
            py: 1.25,
            borderBottom: "1px solid",
            borderColor: "divider",
            "&:last-child": { borderBottom: 0 },
          }}
        >
          <BackupName backup={backup} />
          <Box
            component="dl"
            sx={{
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr)",
              columnGap: 1.5,
              rowGap: 0.5,
              m: 0,
              mt: 1,
            }}
          >
            <BackupFact label={t("created")}>
              <BackupCreated backup={backup} format={format} />
            </BackupFact>
            {backup.corrupt ? (
              <BackupFact label={t("backupsPage.table.checks")}>
                <BackupCorruptReason backup={backup} />
              </BackupFact>
            ) : (
              <>
                <BackupFact label={t("backupsPage.table.purpose")}>
                  {backupPurpose(backup, t)}
                </BackupFact>
                <BackupFact label={t("backupsPage.table.scope")}>
                  <BackupScope backup={backup} />
                </BackupFact>
                <BackupFact label={t("size")}>{format.bytes(backup.totalBytes)}</BackupFact>
                <BackupFact label={t("release")}>{backup.release ?? "—"}</BackupFact>
                <BackupFact label={t("backupsPage.table.checks")}>
                  <BackupChecks backup={backup} format={format} />
                </BackupFact>
              </>
            )}
            <BackupFact label={t("backupsPage.table.locations")}>
              <BackupLocationChips locations={locationsOf(backup)} />
            </BackupFact>
          </Box>
          <BackupActions backup={backup} {...actions} />
        </Box>
      ))}
    </Box>
  );
}

export function BackupsPage() {
  const { apiUrl } = useActivityClient();
  return <BackupsView key={apiUrl} />;
}
function BackupsView() {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const { client, apiUrl } = useActivityClient();
  const queryClient = useQueryClient();
  const register = useServiceJobRegistration();
  const showToast = useAdminToast();
  const copyIntent = useAdminMutationKey(client);

  const [restoreTarget, setRestoreTarget] = useState<AdminServiceBackup | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "valid" | "corrupt">("all");

  const [dialogGeneration, setDialogGeneration] = useState(0);
  const backupsQuery = serviceAdminQueries(client, apiUrl).backups();
  const { data, isLoading, isError, isFetching } = useQuery({
    ...backupsQuery,
    refetchInterval: BACKUP_STATUS_REFETCH_MS,
  });
  const status = useBackupStatus();
  const inventoryUnavailable = status.data?.inventoryAvailable === false;
  const targetEnabled = Boolean(data?.target ?? status.data?.target);
  const exportReady = status.isSuccess && status.data.encryption === "on";
  const copyMutation = useMutation({
    retry: false,
    mutationFn: async (name: string) => {
      const effect = { kind: "backups" } as const;
      const key = copyIntent.forIntent(name);
      const result = await serviceOrThrow(
        sdk.copyAdminServiceBackup(name, { "idempotency-key": key }, undefined, { client }),
      );
      register({ client, apiUrl, jobId: result.jobId, effect });
      showToast(t("backupsPage.copy.queued", { name, jobId: result.jobId }));
      copyIntent.complete(key);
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
  const wide = useMediaQuery(useTheme().breakpoints.up("md"), { defaultMatches: true });
  const emptyMessage =
    sortedBackups.length === 0 ? t("noBackupsFoundYet") : t("noBackupsMatchYourSearch");
  const openRestore = (backup: AdminServiceBackup) => {
    setDialogGeneration((n) => n + 1);
    setRestoreTarget(backup);
  };
  const canDownload = useOpensAttachments();
  const inIphoneApp = useMobileRuntime().platform === "ios";
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const startDownload = async (backup: AdminServiceBackup) => {
    setDownloadError(null);
    try {
      // The browser saves the file itself, straight to disk; a sign-in older
      // than ten minutes takes it through the sign-in-again page first.
      const target = await sdk.getDownloadAdminServiceBackupTarget(backup.name, { client });
      navigateAdminDocument(target.url, "download");
      showToast(t("backupsPage.download.started", { name: backup.name }));
    } catch (failure) {
      setDownloadError(
        failure instanceof ApiNativeDownloadUnavailableError
          ? t("backupsPage.download.unavailable")
          : adminErrorText(failure, t("backupsPage.download.failed")),
      );
    }
  };
  const rowActions: BackupRowActions = {
    canDownload,
    inIphoneApp,
    exportReady,
    copyTarget: targetEnabled,
    onDownload: (backup) => void startDownload(backup),
    onCopy: (backup) => copyMutation.mutate(backup.name),
    onRestore: openRestore,
  };
  const matchedNames = useMemo(
    () =>
      new Set(
        (data?.backups ?? [])
          .filter((backup) => locationsOf(backup).includes("target"))
          .map((backup) => backup.name),
      ),
    [data?.backups],
  );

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
                aria-label={t("refresh")}
                onClick={() => queryClient.invalidateQueries({ queryKey: backupsQuery.queryKey })}
                disabled={isFetching || isLoading}
              >
                <RefreshIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
        }
      />
      <BackupStatusStrip backups={isError ? [] : data?.backups}>
        <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 600 }}>
          {t("backupsPage.status.stored")}
        </Typography>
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
        {copyMutation.error && (
          <Alert severity="error">
            {adminErrorText(copyMutation.error, t("backupsPage.copy.failed"))}
          </Alert>
        )}
        {inIphoneApp && <Alert severity="info">{t("backupsPage.download.inApp")}</Alert>}
        {downloadError && <Alert severity="error">{downloadError}</Alert>}
        {isError && !inventoryUnavailable && (
          <Alert severity="error">{t("failedToLoadBackups")}</Alert>
        )}
        {!!data?.invalidEntryCount && (
          <Alert severity="warning">
            {t("backupsPage.table.invalidEntries", { count: data.invalidEntryCount })}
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
                      inputProps={{ "aria-label": t("backupsPage.table.filter") }}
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
            {wide ? (
              <TableContainer>
                <Table
                  size="small"
                  sx={{
                    tableLayout: "fixed",
                    "& th, & td": { px: 0.75, overflowWrap: "break-word" },
                    // Only the long generated names may break inside a word.
                    "& td:first-of-type": { overflowWrap: "anywhere" },
                    "& .MuiChip-root": { height: "auto", maxWidth: "100%" },
                    "& .MuiChip-label": { whiteSpace: "normal" },
                  }}
                >
                  <colgroup>
                    <col style={{ width: "21%" }} />
                    <col style={{ width: "18%" }} />
                    <col style={{ width: "15%" }} />
                    <col style={{ width: "18%" }} />
                    <col style={{ width: "10%" }} />
                    <col style={{ width: "18%" }} />
                  </colgroup>
                  <TableHead>
                    <TableRow>
                      <TableCell>{t("name")}</TableCell>
                      <TableCell>{t("created")}</TableCell>
                      <TableCell>{t("backupsPage.table.scope")}</TableCell>
                      <TableCell>{t("backupsPage.table.checks")}</TableCell>
                      <TableCell>{t("backupsPage.table.locations")}</TableCell>
                      <TableCell align="right" sx={STICKY_ACTIONS_SX}>
                        {t("actions")}
                      </TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filtered.length === 0 ? (
                      <TableEmptyState colSpan={COLUMNS} message={emptyMessage} />
                    ) : (
                      paged.map((backup) => (
                        <TableRow key={backup.name}>
                          <TableCell>
                            <BackupName backup={backup} />
                            {!backup.corrupt && (
                              <Typography variant="caption" color="textSecondary">
                                {t("release")}: <span>{backup.release ?? "—"}</span>
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell>
                            <BackupCreated backup={backup} format={format} />
                            {!backup.corrupt && (
                              <Typography variant="caption" color="textSecondary">
                                <span>{backupPurpose(backup, t)}</span>,{" "}
                                {format.bytes(backup.totalBytes)}
                              </Typography>
                            )}
                          </TableCell>
                          <TableCell>
                            {backup.corrupt ? (
                              <BackupCorruptReason backup={backup} />
                            ) : (
                              <BackupScope backup={backup} />
                            )}
                          </TableCell>
                          <TableCell>
                            {backup.corrupt ? (
                              "—"
                            ) : (
                              <BackupChecks backup={backup} format={format} />
                            )}
                          </TableCell>
                          <TableCell>
                            <BackupLocationChips locations={locationsOf(backup)} />
                          </TableCell>
                          <TableCell align="right" sx={STICKY_ACTIONS_SX}>
                            <BackupActions backup={backup} {...rowActions} />
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            ) : (
              <BackupCards
                backups={paged}
                emptyMessage={emptyMessage}
                format={format}
                actions={rowActions}
              />
            )}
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
      </BackupStatusStrip>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t.rich("backupsPage.hostCommands", { code })}
      </Typography>
      {data && <Typography variant="caption">{t("backupStorageManaged")}</Typography>}
      <BackupTargetSection
        status={status.data}
        listing={data?.target}
        matchedNames={matchedNames}
      />
      <BackupScheduleSettings
        inventoryLoading={isLoading || status.isLoading}
        targetConfigured={targetEnabled}
        retentionDays={isError || inventoryUnavailable ? null : data?.retentionDays}
      />
    </Stack>
  );
}
