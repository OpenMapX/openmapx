"use client";

import Alert from "@mui/material/Alert";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import MuiLink from "@mui/material/Link";

import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { AdminBackupStatus, AdminServiceBackup } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { serviceAdminQueries } from "@/lib/admin/serviceAdmin";

/** How often the status is read again; the same as the backup list. */
export const BACKUP_STATUS_REFETCH_MS = 60_000;

/** The backup status, read every minute alongside the list. */
export function useBackupStatus() {
  const { client, apiUrl } = useActivityClient();
  return useQuery({
    ...serviceAdminQueries(client, apiUrl).backupStatus(),
    refetchInterval: BACKUP_STATUS_REFETCH_MS,
  });
}

const LEVEL_COLOR = { ok: "success", warning: "warning", critical: "error" } as const;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Box sx={{ minWidth: 0, flex: "1 1 180px" }}>
      <Typography component="dt" variant="caption" sx={{ color: "text.secondary" }}>
        {label}
      </Typography>
      <Typography component="dd" variant="body2" sx={{ m: 0 }}>
        {children}
      </Typography>
    </Box>
  );
}

function JobLink({ jobId }: { jobId: string }) {
  const t = useTranslations("adminServices");
  return (
    <Button
      component={Link}
      href={adminJobHref({ id: jobId, source: "application", returnTo: "/admin/system/backups" })}
      color="inherit"
      size="small"
    >
      {t("backupsPage.status.openJob")}
    </Button>
  );
}

type RestoreTest = NonNullable<AdminBackupStatus["lastRestoreTest"]>;

/** A failed test recorded without a reason gets the headline that claims no cause. */
const UNKNOWN_RESTORE_TEST_REASON = "other" satisfies NonNullable<RestoreTest["reason"]>;
/** How a recorded restore test ended: it loaded, it failed, or it did not run for lack of space. */
export function restoreTestOutcome(test: Pick<RestoreTest, "ok" | "skipped">) {
  if (test.skipped) return "skipped" as const;
  return test.ok ? ("passed" as const) : ("failed" as const);
}

/** The last restore test and whether the weekly test is on. */
function RestoreTestFact({
  test,
  verifyWeekly,
  inventory,
}: {
  test: RestoreTest | null;
  verifyWeekly: boolean;
  inventory: boolean;
}) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const outcome = test ? restoreTestOutcome(test) : null;
  return (
    <Fact label={t("backupsPage.status.restoreTest")}>
      {test && outcome ? (
        <Stack
          component="span"
          direction="row"
          sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}
        >
          <span>{format.dateTime(test.at)}</span>
          <Typography
            variant="body2"
            component="span"
            sx={{ fontWeight: 600, color: outcome === "failed" ? "error.main" : "text.primary" }}
          >
            {t("backupsPage.status.restoreTestOutcome", { outcome })}
          </Typography>
        </Stack>
      ) : inventory ? (
        t("backupsPage.status.none")
      ) : (
        t("backupsPage.status.unknown")
      )}
      <Typography
        component="span"
        variant="caption"
        sx={{ display: "block", color: "text.secondary", overflowWrap: "anywhere" }}
      >
        {test && (
          <Box component="span" sx={{ display: "block" }}>
            {t("backupsPage.status.restoreTestOf", {
              backup: test.backup,
              duration: format.duration(test.durationMs),
            })}
          </Box>
        )}
        {verifyWeekly
          ? t("backupsPage.status.restoreTestWeekly")
          : t("backupsPage.status.restoreTestWeeklyOff")}
      </Typography>
      {/* A failed or skipped test's message is shown in its alert below. */}
      {test && outcome === "passed" && test.message && <AgentMessage message={test.message} />}
    </Fact>
  );
}

/**
 * The operations agent's own note, in English as the agent wrote it, under a
 * translated label; the headline above it says what happened.
 */
function AgentMessage({ message }: { message: string }) {
  const t = useTranslations("adminServices");
  return (
    <Typography
      component="span"
      variant="caption"
      sx={{ display: "block", color: "text.secondary", overflowWrap: "anywhere" }}
    >
      {t("backupsPage.status.agentMessage")}{" "}
      <Typography component="span" variant="inherit" lang="en">
        {message}
      </Typography>
    </Typography>
  );
}

/** The summary and inventory can arrive separately. Never guess which
 * backup the host meant if two instances share a timestamp. */
function latestInstance(status: AdminBackupStatus, backups: readonly AdminServiceBackup[]) {
  if (!status.inventoryAvailable || !status.lastInstanceBackupAt) return;
  const matching = backups.filter(
    (b) => b.scope === "instance" && b.createdAt === status.lastInstanceBackupAt,
  );
  const backup = matching.length === 1 ? matching[0] : undefined;
  if (
    backup?.restorable &&
    !backup.foreign &&
    !backup.incompatibleKeys &&
    !backup.corrupt &&
    backup.checks?.integrity?.ok !== false
  )
    return backup;
  return undefined;
}

export function BackupStatusStrip({
  backups = [],
  children,
}: {
  backups?: readonly AdminServiceBackup[];
  children?: ReactNode;
}) {
  const t = useTranslations("adminServices");
  const { data: status, isError } = useBackupStatus();
  return (
    <>
      {isError && <Alert severity="warning">{t("backupsPage.status.unavailable")}</Alert>}
      {status && (
        <BackupStatusView
          status={status}
          isError={isError}
          latest={isError ? undefined : latestInstance(status, backups)}
        />
      )}
      {children}
      {status && <BackupMaintenance status={status} />}
    </>
  );
}

function BackupStatusView({
  status,
  isError,
  latest,
}: {
  status: AdminBackupStatus;
  isError: boolean;
  latest?: AdminServiceBackup;
}) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const inventory = status.inventoryAvailable;
  const holder = status.slotHolder;
  const holderJob = holder
    ? t("backupsPage.status.holder", { type: holder.type.replaceAll(".", "_") })
    : null;
  const lastRun = status.lastRun;
  const prune = status.lastPrune;
  // An older API states nothing about off-host copies.
  const target = status.target ?? null;
  const encryptionState = isError ? "unknown" : (status.encryption ?? "unknown");
  const expiryRuleState = target?.refusal
    ? "refused"
    : target?.state === "listed"
      ? target.lifecycleRule
      : "unknown";
  // An older API states nothing about restore tests.
  const lastRestoreTest = status.lastRestoreTest ?? null;
  const restoreTestOutcomeNow = lastRestoreTest ? restoreTestOutcome(lastRestoreTest) : null;
  return (
    <Stack
      component="section"
      aria-label={t("backupsPage.status.region")}
      sx={{ gap: 1, overflowWrap: "anywhere" }}
    >
      <Box component="dl" sx={{ m: 0, display: "flex", flexWrap: "wrap", gap: 1 }}>
        <Fact label={t("backupsPage.status.lastInstanceBackup")}>
          {status.lastInstanceBackupAt
            ? format.dateTime(status.lastInstanceBackupAt)
            : inventory
              ? t("backupsPage.status.none")
              : t("backupsPage.status.unknown")}
          {latest && (
            <Typography component="span" variant="body2" sx={{ display: "block", fontWeight: 600 }}>
              {latest.name} ({format.bytes(latest.totalBytes)}){", "}
              {t("backupsPage.table.componentCounts", {
                services: latest.serviceCount,
                volumes: latest.volumeCount,
              })}
            </Typography>
          )}
          {latest?.checks?.integrity?.ok && (
            <Typography component="span" variant="caption" color="textSecondary">
              {t("backupsPage.table.integrityOk", {
                at: format.dateTime(latest.checks.integrity.at),
              })}
            </Typography>
          )}
          {latest?.expiresAt && Date.parse(latest.expiresAt) < Date.now() && (
            <Typography component="span" color="error">
              {" "}
              {t("backupsPage.table.expired")}
            </Typography>
          )}
        </Fact>
        <RestoreTestFact
          test={lastRestoreTest}
          verifyWeekly={status.verifyWeekly ?? false}
          inventory={inventory}
        />
      </Box>
      {lastRestoreTest && restoreTestOutcomeNow !== "passed" && (
        <Alert severity={restoreTestOutcomeNow === "failed" ? "error" : "warning"}>
          {restoreTestOutcomeNow === "failed"
            ? t("backupsPage.status.restoreTestFailed", {
                backup: lastRestoreTest.backup,
                at: format.dateTime(lastRestoreTest.at),
                reason: lastRestoreTest.reason ?? UNKNOWN_RESTORE_TEST_REASON,
              })
            : t(
                lastRestoreTest.skipped === "disk"
                  ? "backupsPage.status.restoreTestSkipped"
                  : "backupsPage.status.unknownSkip",
                {
                  backup: lastRestoreTest.backup,
                  at: format.dateTime(lastRestoreTest.at),
                },
              )}
          {lastRestoreTest.message && (
            <Box component="details" sx={{ mt: 0.5 }}>
              <Typography
                variant="body2"
                component="summary"
                sx={{ cursor: "pointer", fontWeight: 600 }}
              >
                {t("backupsPage.status.inspect")}
              </Typography>
              <AgentMessage message={lastRestoreTest.message} />
            </Box>
          )}
        </Alert>
      )}
      {latest &&
        lastRestoreTest &&
        (latest.name !== lastRestoreTest.backup ||
          Date.parse(latest.createdAt) > Date.parse(lastRestoreTest.at)) && (
          <Typography variant="body2">
            {t("backupsPage.status.differentBackup", { name: latest.name })}
          </Typography>
        )}
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 21rem),1fr))",
          gap: 1.5,
          pt: 1.25,
          borderTop: 1,
          borderColor: "divider",
        }}
      >
        <Stack sx={{ gap: 0.75 }}>
          <Box component="dl" sx={{ m: 0, display: "flex", flexWrap: "wrap", gap: 1 }}>
            <Fact label={t("backupsPage.status.encryption")}>
              {t("backupsPage.status.encryptionValue", { state: encryptionState })}
            </Fact>
            {target && (
              <>
                <Fact label={t("backupsPage.status.newestOffHostCopy")}>
                  {status.newestOffHostCopyAt
                    ? format.dateTime(status.newestOffHostCopyAt)
                    : target.state === "listed"
                      ? t("backupsPage.status.none")
                      : t("backupsPage.status.unknown")}
                </Fact>
                <Fact label={t("backupsPage.status.expiryRule")}>
                  {t("backupsPage.status.expiryRuleValue", { state: expiryRuleState })}
                </Fact>
              </>
            )}
          </Box>

          {!isError &&
            (target || inventory) &&
            (target?.state !== "listed" ||
              target.refusal ||
              target.lastCopy?.outcome === "failed" ||
              target.lastRetention?.ok === false ||
              !target.copyCount) && (
              <Typography variant="body2">
                {!target
                  ? t("backupsPage.target.none")
                  : target.state === "listed" &&
                      target.copyCount === 0 &&
                      target.lastCopy?.outcome !== "failed"
                    ? t("backupsPage.target.copies", { count: 0 })
                    : target.lastCopy?.outcome === "failed"
                      ? t("backupsPage.status.copyFailed")
                      : t("backupsPage.status.reviewTarget")}{" "}
                <MuiLink href="#backup-target">{t("backupsPage.target.title")}</MuiLink>
              </Typography>
            )}
        </Stack>
        {!isError && encryptionState !== "on" && (
          <Box>
            <Typography
              variant="body2"
              sx={{
                fontWeight: 600,
                color: encryptionState === "unsupported" ? "error.main" : "text.primary",
              }}
            >
              {t("backupsPage.status.exportsBlocked")}
            </Typography>
            {inventory && (
              <Typography variant="body2">{t("backupsPage.status.localRecovery")}</Typography>
            )}
            <Box component="details">
              <Typography variant="body2" component="summary" sx={{ cursor: "pointer", py: 0.5 }}>
                {t("backupsPage.status.configure")}
              </Typography>
              <Typography variant="body2" color="textSecondary">
                {t("backupsPage.status.exportHelp", { state: encryptionState })}
              </Typography>
            </Box>
          </Box>
        )}
      </Box>
      {status.backupsFilesystem && status.backupsFilesystem.level !== "ok" && (
        <Alert severity={status.backupsFilesystem.level === "critical" ? "error" : "warning"}>
          {t("backupsPage.status.storage")}:{" "}
          {t("backupsPage.status.level", { level: status.backupsFilesystem.level })},{" "}
          {t("backupsPage.status.free", {
            free: format.bytes(status.backupsFilesystem.freeBytes),
            capacity: format.bytes(status.backupsFilesystem.totalBytes),
          })}
          <MuiLink component={Link} href="/admin/system/health" sx={{ display: "block" }}>
            {t("backupsPage.status.inspectStorage")}
          </MuiLink>
        </Alert>
      )}
      {holder && holderJob && (
        <Alert severity="info" action={<JobLink jobId={holder.jobId} />}>
          <Typography variant="body2">
            {holder.status === "queued"
              ? t("backupsPage.status.queued", { job: holderJob })
              : holder.startedAt
                ? t("backupsPage.status.runningSince", {
                    job: holderJob,
                    since: format.dateTime(holder.startedAt),
                  })
                : t("backupsPage.status.running", { job: holderJob })}
          </Typography>
          <Typography variant="body2">{t("backupsPage.status.concurrent")}</Typography>
        </Alert>
      )}
      {status.verifying === true && (
        <Alert severity="info">
          {t("backupsPage.status.verifying")}
          <Typography variant="body2">{t("backupsPage.status.restoreLockHelp")}</Typography>
          <MuiLink
            href="https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains"
            target="_blank"
            rel="noopener"
            variant="body2"
          >
            {t("backupsPage.status.restoreLockGuide")}
          </MuiLink>
        </Alert>
      )}
      {status.stale && (
        <Alert severity={status.stale.severity === "critical" ? "error" : "warning"}>
          {t("backupsPage.status.stale", { since: format.dateTime(status.stale.since) })}
        </Alert>
      )}
      {lastRun && lastRun.outcome !== "succeeded" && (
        <Alert severity="error" action={<JobLink jobId={lastRun.jobId} />}>
          {lastRun.outcome === "failed"
            ? t("backupsPage.status.lastRunFailed", { at: format.dateTime(lastRun.at) })
            : t("backupsPage.status.lastRunRecovery", { at: format.dateTime(lastRun.at) })}
        </Alert>
      )}
      {prune && !prune.ok && (
        <Alert severity="warning">
          {prune.problems?.length
            ? t("backupsPage.status.pruneProblems", {
                at: format.dateTime(prune.at),
                problems: prune.problems.join("; "),
              })
            : t("backupsPage.status.pruneFailedNoDetail", { at: format.dateTime(prune.at) })}
        </Alert>
      )}
      {!inventory && (
        <Alert severity="warning" role="alert">
          {t("backupsPage.status.storeUnavailable")}
        </Alert>
      )}
    </Stack>
  );
}

function BackupMaintenance({ status }: { status: AdminBackupStatus }) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const { lastRun, lastPrune: prune, inventoryAvailable: inventory } = status;
  return (
    <Box component="section" sx={{ overflowWrap: "anywhere" }}>
      <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 600, mb: 1 }}>
        {t("backupsPage.status.maintenance")}
      </Typography>
      <Box component="dl" sx={{ m: 0, display: "flex", flexWrap: "wrap", gap: 2 }}>
        {" "}
        <Fact label={t("backupsPage.status.nextBackup")}>
          {status.scheduleEnabled ? (
            <>
              {status.nextScheduledAt
                ? format.dateTime(status.nextScheduledAt)
                : t("backupsPage.status.nextUnknown")}
              <Typography
                component="span"
                variant="caption"
                sx={{ display: "block", color: "text.secondary" }}
              >
                {status.scheduleTime
                  ? t("backupsPage.status.scheduleDaily", { time: status.scheduleTime })
                  : t("backupsPage.status.scheduleDefault")}
              </Typography>
            </>
          ) : (
            t("backupsPage.status.scheduleOff")
          )}
        </Fact>
        <Fact label={t("backupsPage.status.storage")}>
          {status.backupsFilesystem ? (
            <Stack
              component="span"
              direction="row"
              sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}
            >
              <span>
                {t("backupsPage.status.free", {
                  free: format.bytes(status.backupsFilesystem.freeBytes),
                  capacity: format.bytes(status.backupsFilesystem.totalBytes),
                })}
              </span>
              <Chip
                size="small"
                variant="outlined"
                color={LEVEL_COLOR[status.backupsFilesystem.level]}
                label={t("backupsPage.status.level", { level: status.backupsFilesystem.level })}
              />
            </Stack>
          ) : (
            t("backupsPage.status.notReported")
          )}
        </Fact>
        <Fact label={t("backupsPage.status.stored")}>
          {status.count !== null && status.totalBytes !== null
            ? t("backupsPage.status.storedValue", {
                count: status.count,
                size: format.bytes(status.totalBytes),
              })
            : t("backupsPage.status.unknown")}
        </Fact>
        <Fact label={t("backupsPage.status.lastRun")}>
          {lastRun
            ? t("backupsPage.status.lastRunValue", {
                outcome: lastRun.outcome,
                at: format.dateTime(lastRun.at),
              })
            : t("backupsPage.status.none")}
        </Fact>
        <Fact label={t("backupsPage.status.lastPrune")}>
          {prune
            ? prune.ok
              ? t("backupsPage.status.pruneSucceeded", { at: format.dateTime(prune.at) })
              : t("backupsPage.status.pruneFailed", { at: format.dateTime(prune.at) })
            : inventory
              ? t("backupsPage.status.none")
              : t("backupsPage.status.unknown")}
        </Fact>
      </Box>
    </Box>
  );
}
