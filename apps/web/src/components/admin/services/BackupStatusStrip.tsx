"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import MuiLink from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { AdminBackupStatus } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { serviceAdminQueries } from "@/lib/admin/serviceAdmin";
import { useActivityClient } from "../activity/activityQueries";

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
    <Box sx={{ minWidth: { xs: "100%", sm: 180 }, flex: "1 1 180px" }}>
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
      href={adminJobHref({ id: jobId, source: "application" })}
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
          <Chip
            size="small"
            variant="outlined"
            color={outcome === "passed" ? "success" : outcome === "failed" ? "error" : "warning"}
            label={t("backupsPage.status.restoreTestOutcome", { outcome })}
          />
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
        {test
          ? t("backupsPage.status.restoreTestOf", {
              backup: test.backup,
              duration: format.duration(test.durationMs),
            })
          : null}
        {test ? " · " : null}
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

/**
 * What the Backups page shows above the list: the last instance backup, the
 * next scheduled one, the backups filesystem, the last prune and the last run,
 * the last restore test and whether the weekly test is on, whether copies are
 * encrypted and, with an off-host target, its newest copy and its expiry rule,
 * with the job that holds the backup slot, a restore test that runs, and any
 * staleness or failure.
 */
export function BackupStatusStrip() {
  const t = useTranslations("adminServices");
  const { data: status, isError } = useBackupStatus();
  return (
    <>
      {isError && <Alert severity="warning">{t("backupsPage.status.unavailable")}</Alert>}
      {status && <BackupStatusView status={status} isError={isError} />}
    </>
  );
}

function BackupStatusView({ status, isError }: { status: AdminBackupStatus; isError: boolean }) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const inventory = status.inventoryAvailable;
  const holder = status.slotHolder;
  const holderJob = holder
    ? t("backupsPage.status.holder", {
        type: holder.type.replaceAll(".", "_"),
        operation: holder.operation ?? "",
      })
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
  const verification = status.verification ?? null;
  const restoreTestJob = verification?.level === "restore" ? verification : null;
  const restoreTestOutcomeNow = lastRestoreTest ? restoreTestOutcome(lastRestoreTest) : null;
  // A job whose payload names no backup gets the sentences without a name.
  const restoreTestJobText = (job: NonNullable<typeof restoreTestJob>) => {
    const backup = job.name;
    if (job.status === "queued")
      return backup !== null
        ? t("backupsPage.status.restoreTestQueued", { backup })
        : t("backupsPage.status.restoreTestQueuedUnnamed");
    if (job.startedAt) {
      const since = format.dateTime(job.startedAt);
      return backup !== null
        ? t("backupsPage.status.restoreTestRunningSince", { backup, since })
        : t("backupsPage.status.restoreTestRunningSinceUnnamed", { since });
    }
    return backup !== null
      ? t("backupsPage.status.restoreTestRunning", { backup })
      : t("backupsPage.status.restoreTestRunningUnnamed");
  };
  return (
    <Stack sx={{ gap: 1 }}>
      <Paper
        variant="outlined"
        component="section"
        aria-label={t("backupsPage.status.region")}
        sx={{ p: 2 }}
      >
        <Box
          component="dl"
          sx={{ m: 0, display: "flex", flexWrap: "wrap", columnGap: 3, rowGap: 1.5 }}
        >
          <Fact label={t("backupsPage.status.lastInstanceBackup")}>
            {status.lastInstanceBackupAt
              ? format.dateTime(status.lastInstanceBackupAt)
              : inventory
                ? t("backupsPage.status.none")
                : t("backupsPage.status.unknown")}
          </Fact>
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
          <RestoreTestFact
            test={lastRestoreTest}
            verifyWeekly={status.verifyWeekly ?? false}
            inventory={inventory}
          />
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
      </Paper>
      {!isError && encryptionState !== "on" && (
        <Alert
          severity={encryptionState === "unsupported" ? "error" : "warning"}
          sx={{ overflowWrap: "anywhere" }}
        >
          <AlertTitle>{t("backupsPage.status.exportsBlocked")}</AlertTitle>
          <Typography variant="body2">
            {t("backupsPage.status.exportHelp", { state: encryptionState })}
          </Typography>
          <Typography variant="body2">{t("backupsPage.status.localRecovery")}</Typography>
        </Alert>
      )}
      {holder && holderJob && holder.jobId !== restoreTestJob?.jobId && (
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
      {restoreTestJob && (
        <Alert severity="info" action={<JobLink jobId={restoreTestJob.jobId} />}>
          {restoreTestJobText(restoreTestJob)}
        </Alert>
      )}
      {status.verifying === true && !restoreTestJob && holder?.type !== "backup.verify.run" && (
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
      {lastRestoreTest && restoreTestOutcomeNow === "failed" && (
        <Alert severity="error">
          {t("backupsPage.status.restoreTestFailed", {
            backup: lastRestoreTest.backup,
            at: format.dateTime(lastRestoreTest.at),
            reason: lastRestoreTest.reason ?? UNKNOWN_RESTORE_TEST_REASON,
          })}
          {lastRestoreTest.message && <AgentMessage message={lastRestoreTest.message} />}
        </Alert>
      )}
      {lastRestoreTest && restoreTestOutcomeNow === "skipped" && (
        <Alert severity="warning">
          {t("backupsPage.status.restoreTestSkipped", {
            backup: lastRestoreTest.backup,
            at: format.dateTime(lastRestoreTest.at),
          })}
          {lastRestoreTest.message && <AgentMessage message={lastRestoreTest.message} />}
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
