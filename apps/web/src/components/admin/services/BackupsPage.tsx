"use client";

import CloudUploadIcon from "@mui/icons-material/CloudUpload";
import DeleteIcon from "@mui/icons-material/Delete";
import DownloadIcon from "@mui/icons-material/Download";
import FactCheckIcon from "@mui/icons-material/FactCheck";
import RefreshIcon from "@mui/icons-material/Refresh";
import RestoreIcon from "@mui/icons-material/Restore";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormGroup from "@mui/material/FormGroup";
import FormHelperText from "@mui/material/FormHelperText";
import FormLabel from "@mui/material/FormLabel";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import { type Theme, useTheme } from "@mui/material/styles";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { ApiNativeDownloadUnavailableError } from "@openmapx/core";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { AdminBackupLocation, AdminServiceBackup } from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useMemo, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { navigateAdminDocument } from "@/lib/admin/adminDocumentExit";
import { type AdminFormatters, useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { serviceAdminQueries, serviceOrThrow } from "@/lib/admin/serviceAdmin";
import { useServiceJobRegistration } from "@/lib/admin/serviceAdminJobs";
import { useAdminMutationKey, useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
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
import {
  BACKUP_STATUS_REFETCH_MS,
  BackupStatusStrip,
  restoreTestOutcome,
  useBackupStatus,
} from "./BackupStatusStrip";
import { BackupLocationChips, BackupTargetSection } from "./BackupTargetSection";

const COLUMNS = 9;

/** Where a backup is kept; an older API lists only the local store. */
function locationsOf(backup: AdminServiceBackup): readonly AdminBackupLocation[] {
  return backup.locations ?? ["local"];
}

function isExpired(backup: AdminServiceBackup): boolean {
  return !!backup.expiresAt && Date.parse(backup.expiresAt) < Date.now();
}

/** The restore test queued or running now, and the backup it tests. */
interface RunningRestoreTest {
  name: string | null;
  status: "queued" | "running" | "cancel_pending";
}

function BackupChecks({
  backup,
  format,
  testing,
}: {
  backup: AdminServiceBackup;
  format: AdminFormatters;
  testing: RunningRestoreTest | null;
}) {
  const t = useTranslations("adminServices");
  const integrity = backup.checks?.integrity ?? null;
  const restoreTest = backup.checks?.restoreTest ?? null;
  const tested = testing !== null && testing.name === backup.name;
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
            result: restoreTestOutcome(restoreTest),
            at: format.dateTime(restoreTest.at),
          })}
        </Typography>
      )}
      {tested && (
        <Chip
          size="small"
          color="info"
          variant="outlined"
          icon={
            <CircularProgress
              size={12}
              color="inherit"
              aria-label={t("backupsPage.verify.row", { status: testing.status })}
            />
          }
          label={t("backupsPage.verify.row", { status: testing.status })}
          sx={{ mt: 0.5 }}
        />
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
  /** False while the page does not yet know whether a download would be encrypted. */
  downloadReady: boolean;
  /** Whether the applied recipients cannot be encrypted to, so the API refuses every download. */
  downloadUnsupported: boolean;
  /** Whether an off-host target is enabled to copy to. */
  copyTarget: boolean;
  onDownload: (backup: AdminServiceBackup) => void;
  onCopy: (backup: AdminServiceBackup) => void;
  /** The restore test queued or running now; null when none is. */
  testing: RunningRestoreTest | null;
  /**
   * Whether a restore test or a copy is known to run, so no test can start: a
   * request for either is pending, a verification job is active, the status
   * names a copy as the backup job holding the slot, or the agent reports a
   * restore test (a host command's, which no job shows).
   */
  testBusy: boolean;
  onTestRestore: (backup: AdminServiceBackup) => void;
  onRestore: (backup: AdminServiceBackup) => void;
  onDelete: (backup: AdminServiceBackup) => void;
}

function BackupActions({
  backup,
  downloadReady,
  downloadUnsupported,
  copyTarget,
  onDownload,
  onCopy,
  testBusy,
  onTestRestore,
  onRestore,
  onDelete,
}: BackupRowActions & { backup: AdminServiceBackup }) {
  const t = useTranslations("adminServices");
  const expired = isExpired(backup);
  const unsafe = backup.corruptReason === "unsafe_entry";
  function copyBlockedReason() {
    if (!copyTarget) return t("backupsPage.copy.noTarget");
    if (backup.corrupt) return t("backupsPage.copy.corrupt");
    if (backup.foreign) return t("backupsPage.copy.foreign");
    if (backup.incompatibleKeys) return t("backupsPage.copy.incompatibleKeys");
    if (locationsOf(backup).includes("target")) return t("backupsPage.copy.copied");
    return null;
  }
  const copyBlocked = copyBlockedReason();
  const instance = backup.scope === "instance";
  const testBlocked = backup.corrupt
    ? t("backupsPage.verify.corrupt")
    : !instance
      ? t("backupsPage.verify.notInstance")
      : testBusy
        ? t("backupsPage.verify.busy")
        : null;
  const testBlockedId = useId();
  return (
    <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap", justifyContent: "flex-end" }}>
      <Tooltip
        title={
          backup.corrupt
            ? t("backupsPage.download.corrupt")
            : downloadUnsupported
              ? t("backupsPage.download.unsupported")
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
            disabled={backup.corrupt || !downloadReady || downloadUnsupported}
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
      {/* Blocked, it stays focusable and says why, for keyboard and screen-reader users too. */}
      <Tooltip title={testBlocked ?? t("backupsPage.verify.action")}>
        <IconButton
          size="small"
          aria-label={t("backupActionNamed", {
            actionLabel: t("backupsPage.verify.action"),
            name: backup.name,
          })}
          {...(testBlocked ? { "aria-disabled": true, "aria-describedby": testBlockedId } : {})}
          disableRipple={testBlocked !== null}
          onClick={() => {
            if (testBlocked === null) onTestRestore(backup);
          }}
          sx={testBlocked ? { color: "action.disabled", cursor: "default" } : undefined}
        >
          <FactCheckIcon fontSize="small" />
        </IconButton>
      </Tooltip>
      {testBlocked && (
        <Box component="span" id={testBlockedId} sx={VISUALLY_HIDDEN}>
          {testBlocked}
        </Box>
      )}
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
            aria-label={t("backupActionNamed", {
              actionLabel: t("restoreBackup"),
              name: backup.name,
            })}
            onClick={() => onRestore(backup)}
            disabled={backup.corrupt || expired}
          >
            <RestoreIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={unsafe ? t("backupsPage.table.unsafeDeleteRefused") : t("deleteBackup")}>
        <span>
          <IconButton
            size="small"
            color="error"
            aria-label={t("backupActionNamed", {
              actionLabel: t("deleteBackup"),
              name: backup.name,
            })}
            disabled={unsafe}
            onClick={() => onDelete(backup)}
          >
            <DeleteIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
    </Stack>
  );
}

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
      <Typography component="dd" variant="body2" sx={{ m: 0, minWidth: 0 }}>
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
          <Stack direction="row" sx={{ alignItems: "flex-start", gap: 1 }}>
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <BackupName backup={backup} />
            </Box>
            <BackupActions backup={backup} {...actions} />
          </Stack>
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
                  <BackupChecks backup={backup} format={format} testing={actions.testing} />
                </BackupFact>
              </>
            )}
            <BackupFact label={t("backupsPage.table.locations")}>
              <BackupLocationChips locations={locationsOf(backup)} />
            </BackupFact>
          </Box>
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
  const tCommon = useTranslations("common");
  const { client, apiUrl } = useActivityClient();
  const queryClient = useQueryClient();
  const register = useServiceJobRegistration();
  const showToast = useAdminToast();
  const [lastAcceptedJobId, setLastAcceptedJobId] = useState<string | null>(null);
  const createIntent = useAdminMutationKey(client),
    deleteIntent = useAdminMutationKey(client),
    copyIntent = useAdminMutationKey(client),
    verifyIntent = useAdminMutationKey(client);

  const [createName, setCreateName] = useState("");
  // Checked by default whenever a target is enabled; the operator can opt out per backup.
  const [skipCopyOffHost, setSkipCopyOffHost] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<AdminServiceBackup | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminServiceBackup | null>(null);
  const [deleteLocations, setDeleteLocations] = useState<AdminBackupLocation[]>([
    "local",
    "target",
  ]);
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
  const statusQueryKey = serviceAdminQueries(client, apiUrl).backupStatus().queryKey;
  // An older API states no verification job.
  const activeVerification = status.data?.verification ?? null;
  const restoreTestJob: RunningRestoreTest | null =
    activeVerification?.level === "restore"
      ? { name: activeVerification.name, status: activeVerification.status }
      : null;
  const inventoryUnavailable = status.data?.inventoryAvailable === false;
  const targetEnabled = Boolean(data?.target ?? status.data?.target);
  const targetLabel = data?.target?.label ?? status.data?.target?.label ?? "";
  const copyOffHost = targetEnabled && !skipCopyOffHost;
  const createMutation = useMutation({
    retry: false,
    mutationFn: async ({ name, copy }: { name: string; copy: boolean }) => {
      const execution = createOwner;
      const effect = { kind: "backups" } as const;
      const key = createIntent.forIntent(JSON.stringify([name.trim(), copy]));
      try {
        const result = await serviceOrThrow(
          sdk.createAdminServiceBackup(
            { "idempotency-key": key },
            { name: name.trim() || undefined, ...(copy ? { copyOffHost: true } : {}) },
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
  const copyMutation = useMutation({
    retry: false,
    mutationFn: async (name: string) => {
      const effect = { kind: "backups" } as const;
      const key = copyIntent.forIntent(name);
      try {
        const result = await serviceOrThrow(
          sdk.copyAdminServiceBackup(name, { "idempotency-key": key }, undefined, { client }),
        );
        register({ client, apiUrl, jobId: result.jobId, effect });
        setLastAcceptedJobId(result.jobId);
        showToast(t("backupsPage.copy.queued", { name, jobId: result.jobId }));
        copyIntent.complete(key);
      } catch (error) {
        showToast(adminErrorText(error, t("backupsPage.copy.failed")), "error");
        throw error;
      }
    },
  });
  const verifyMutation = useMutation({
    retry: false,
    mutationFn: async (name: string) => {
      const effect = { kind: "backups" } as const;
      const key = verifyIntent.forIntent(name);
      try {
        const result = await serviceOrThrow(
          sdk.verifyAdminServiceBackup(
            name,
            { level: "restore" },
            { "idempotency-key": key },
            { client },
          ),
        );
        register({ client, apiUrl, jobId: result.jobId, effect });
        setLastAcceptedJobId(result.jobId);
        showToast(t("backupsPage.verify.queued", { name, jobId: result.jobId }));
        verifyIntent.complete(key);
      } catch (error) {
        showToast(adminErrorText(error, t("backupsPage.verify.failed")), "error");
        throw error;
      } finally {
        void queryClient.invalidateQueries({ queryKey: statusQueryKey });
      }
    },
  });
  const deleteMutation = useMutation({
    retry: false,
    mutationFn: async ({ name, locations }: { name: string; locations: AdminBackupLocation[] }) => {
      const execution = deleteOwner;
      const effect = { kind: "backups" } as const;
      const key = deleteIntent.forIntent(JSON.stringify([dialogGeneration, name, locations]));
      try {
        const result = await serviceOrThrow(
          sdk.deleteAdminServiceBackup(name, { "idempotency-key": key }, { locations }, { client }),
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
  const wide = useMediaQuery(useTheme().breakpoints.up("md"), { defaultMatches: true });
  const emptyMessage =
    sortedBackups.length === 0 ? t("noBackupsFoundYet") : t("noBackupsMatchYourSearch");
  const openRestore = (backup: AdminServiceBackup) => {
    setDialogGeneration((n) => n + 1);
    setRestoreTarget(backup);
  };
  const openDelete = (backup: AdminServiceBackup) => {
    deleteMutation.reset();
    setDeleteError(null);
    setDeleteLocations(["local", "target"]);
    setDialogGeneration((n) => n + 1);
    setDeleteTarget(backup);
  };
  const deleteOnTarget = deleteTarget ? locationsOf(deleteTarget).includes("target") : false;
  // The dialog always names what goes: a backup without a copy on the target
  // is deleted locally only, so an unreachable target cannot hold it back.
  const chosenLocations: AdminBackupLocation[] = deleteOnTarget ? deleteLocations : ["local"];
  const toggleDeleteLocation = (location: AdminBackupLocation, checked: boolean) =>
    setDeleteLocations((current) =>
      checked
        ? (["local", "target"] as const).filter(
            (entry) => entry === location || current.includes(entry),
          )
        : current.filter((entry) => entry !== location),
    );
  // The applied recipients decide whether a download is encrypted. When they
  // cannot be read, the page warns as if the file were plain.
  const recipients = useQuery({
    queryKey: ["admin", "platform", "backupRecipients", apiUrl],
    retry: false,
    queryFn: async ({ signal }) =>
      sdk.unwrapAdminResponse(await sdk.getAdminPlatformConfiguration({ client, signal })).values
        .backupRecipients,
  });
  const [downloadTarget, setDownloadTarget] = useState<AdminServiceBackup | null>(null);
  const startDownload = async (backup: AdminServiceBackup) => {
    setDownloadTarget(null);
    try {
      // The browser saves the file itself, straight to disk; a sign-in older
      // than ten minutes takes it through the sign-in-again page first.
      const target = await sdk.getDownloadAdminServiceBackupTarget(backup.name, { client });
      navigateAdminDocument(target.url, "download");
      showToast(t("backupsPage.download.started", { name: backup.name }));
    } catch (failure) {
      showToast(
        failure instanceof ApiNativeDownloadUnavailableError
          ? t("backupsPage.download.unavailable")
          : adminErrorText(failure, t("backupsPage.download.failed")),
        "error",
      );
    }
  };
  const rowActions: BackupRowActions = {
    downloadReady: !recipients.isPending,
    downloadUnsupported: status.data?.encryption === "unsupported",
    copyTarget: targetEnabled,
    onDownload: (backup) => {
      if (recipients.isSuccess && recipients.data.length > 0) void startDownload(backup);
      else setDownloadTarget(backup);
    },
    onCopy: (backup) => copyMutation.mutate(backup.name),
    testing: restoreTestJob,
    // One long job at a time: a copy blocks a test as much as another test does.
    testBusy:
      verifyMutation.isPending ||
      copyMutation.isPending ||
      activeVerification !== null ||
      status.data?.slotHolder?.type === "backup.copy.run" ||
      status.data?.verifying === true,
    onTestRestore: (backup) => verifyMutation.mutate(backup.name),
    onRestore: openRestore,
    onDelete: openDelete,
  };
  const localNames = useMemo(
    () => new Set((data?.backups ?? []).map((backup) => backup.name)),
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
      <BackupTargetSection status={status.data} listing={data?.target} localNames={localNames} />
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
          {targetEnabled && (
            <FormControlLabel
              control={
                <Checkbox
                  size="small"
                  checked={copyOffHost}
                  onChange={(event) => setSkipCopyOffHost(!event.target.checked)}
                />
              }
              label={t("backupsPage.copy.alsoCopy")}
              sx={{ mr: 0 }}
            />
          )}
          <Button
            variant="contained"
            size="small"
            onClick={() => createMutation.mutate({ name: createName, copy: copyOffHost })}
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
      {data && <Typography variant="caption">{t("backupStorageManaged")}</Typography>}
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
                  <col style={{ width: "16%" }} />
                  <col style={{ width: "12%" }} />
                  <col style={{ width: "12%" }} />
                  <col style={{ width: "11%" }} />
                  <col style={{ width: "8%" }} />
                  <col style={{ width: "9%" }} />
                  <col style={{ width: "13%" }} />
                  <col style={{ width: "9%" }} />
                  <col style={{ width: "10%" }} />
                </colgroup>
                <TableHead>
                  <TableRow>
                    <TableCell>{t("name")}</TableCell>
                    <TableCell>{t("created")}</TableCell>
                    <TableCell>{t("backupsPage.table.purpose")}</TableCell>
                    <TableCell>{t("backupsPage.table.scope")}</TableCell>
                    <TableCell>{t("size")}</TableCell>
                    <TableCell>{t("release")}</TableCell>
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
                        </TableCell>
                        <TableCell>
                          <BackupCreated backup={backup} format={format} />
                        </TableCell>
                        {backup.corrupt ? (
                          <TableCell colSpan={2}>
                            <BackupCorruptReason backup={backup} />
                          </TableCell>
                        ) : (
                          <>
                            <TableCell>{backupPurpose(backup, t)}</TableCell>
                            <TableCell>
                              <BackupScope backup={backup} />
                            </TableCell>
                          </>
                        )}
                        <TableCell sx={{ whiteSpace: "nowrap" }}>
                          {backup.corrupt ? "—" : format.bytes(backup.totalBytes)}
                        </TableCell>
                        <TableCell sx={{ whiteSpace: "nowrap" }}>
                          {backup.corrupt ? "—" : (backup.release ?? "—")}
                        </TableCell>
                        <TableCell>
                          {backup.corrupt ? (
                            "—"
                          ) : (
                            <BackupChecks
                              backup={backup}
                              format={format}
                              testing={rowActions.testing}
                            />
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
          {deleteOnTarget && (
            <FormControl component="fieldset" error={deleteLocations.length === 0} sx={{ mt: 1.5 }}>
              <FormLabel component="legend">{t("backupsPage.delete.locations")}</FormLabel>
              <FormGroup>
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={deleteLocations.includes("local")}
                      onChange={(event) => toggleDeleteLocation("local", event.target.checked)}
                    />
                  }
                  label={t("backupsPage.delete.local")}
                />
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={deleteLocations.includes("target")}
                      onChange={(event) => toggleDeleteLocation("target", event.target.checked)}
                    />
                  }
                  label={t("backupsPage.delete.target", { label: targetLabel })}
                />
              </FormGroup>
              {deleteLocations.length === 0 && (
                <FormHelperText>{t("backupsPage.delete.noneSelected")}</FormHelperText>
              )}
            </FormControl>
          )}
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
            disabled={deleteMutation.isPending || !deleteTarget || chosenLocations.length === 0}
            onClick={() =>
              deleteTarget &&
              deleteMutation.mutate({ name: deleteTarget.name, locations: chosenLocations })
            }
          >
            {deleteMutation.isPending ? t("queueing") : t("delete")}
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog
        open={!!downloadTarget}
        onClose={() => setDownloadTarget(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>{t("backupsPage.download.plainTitle")}</DialogTitle>
        <DialogContent>
          <Alert severity="warning" variant="outlined" sx={{ mb: 1.5 }}>
            {recipients.isSuccess
              ? t("backupsPage.download.plainWarning")
              : t("backupsPage.download.unknownWarning")}
          </Alert>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {t.rich("backupsPage.download.target", {
              name: downloadTarget?.name ?? "",
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("backupsPage.download.reauthentication")}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDownloadTarget(null)}>{tCommon("cancel")}</Button>
          <Button
            variant="contained"
            color="warning"
            disabled={!downloadTarget}
            onClick={() => downloadTarget && void startDownload(downloadTarget)}
          >
            {t("backupsPage.download.confirm")}
          </Button>
        </DialogActions>
      </Dialog>
      <BackupScheduleSettings targetConfigured={targetEnabled} />
    </Stack>
  );
}
