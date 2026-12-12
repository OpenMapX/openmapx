"use client";

import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import PendingIcon from "@mui/icons-material/RadioButtonUnchecked";
import Alert, { type AlertColor } from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  ADMIN_SYSTEM_REVERT_CONFIRMATION,
  type AdminSystemStatus,
  type AdminSystemUpdate,
} from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";

const RELEASES_URL = "https://github.com/openmapx/openmapx/releases/tag/v";
const COMPARE_URL = "https://github.com/openmapx/openmapx/compare/";
/** The impacts a release note may declare; any other value is shown as written. */
const KNOWN_IMPACTS = new Set(["breaking", "migration", "security", "operator-action"]);
const code = (chunks: ReactNode) => <code>{chunks}</code>;

type Release = AdminSystemStatus["release"];

const OUTCOME_SEVERITY: Record<NonNullable<AdminSystemUpdate["outcome"]>, AlertColor> = {
  committed: "success",
  reverted: "info",
  contained: "warning",
  rolled_back: "warning",
  partial: "error",
  unknown: "error",
};

/**
 * The outcome of an update as the admin sees it. An open update without an
 * outcome (its helper stopped before writing one) reads as unknown.
 */
export function UpdateOutcomeBanner({ update }: { update: AdminSystemUpdate }) {
  const t = useTranslations("adminSystem.maintenance");
  const outcome = update.outcome ?? (update.open ? "unknown" : null);
  if (!outcome) return null;
  const from = update.fromRelease;
  const backup = update.backup;
  const text = (() => {
    switch (outcome) {
      case "committed":
        return t("outcomeCommitted", { to: update.toRelease });
      case "contained":
        return update.message
          ? t("outcomeContained", { from, message: update.message.replace(/[.\s]+$/, "") })
          : t("outcomeContainedNoReason", { from });
      case "rolled_back":
        return update.failedService
          ? t("outcomeRolledBack", { from, service: update.failedService })
          : t("outcomeRolledBackNoService", { from });
      case "partial":
        return backup
          ? t("outcomePartial", { from, backup: backup.name })
          : t("outcomePartialNoBackup");
      case "reverted":
        return backup?.createdAt
          ? t("outcomeReverted", { from, createdAt: backup.createdAt })
          : t("outcomeRevertedNoTime", { from });
      case "unknown":
        return t.rich("outcomeUnknown", { code });
    }
  })();
  return (
    <Alert severity={OUTCOME_SEVERITY[outcome]} sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
      {text}
    </Alert>
  );
}

/** The helper phases of an update, as the steps of the update sequence they belong to. */
const PHASE_STEPS = ["verify", "render", "migrate", "replace", "soak"] as const;
const PHASE_POSITION: Record<string, { step: number; done: boolean }> = {
  verifying: { step: 0, done: false },
  rendering: { step: 1, done: false },
  committed: { step: 1, done: true },
  migrating: { step: 2, done: false },
  migrated: { step: 2, done: true },
  replacing: { step: 3, done: false },
  soaking: { step: 4, done: false },
};

/** The steps of a running update with their state, from the helper's progress phase. */
export function UpdatePhases({ update }: { update: AdminSystemUpdate }) {
  const t = useTranslations("adminSystem.maintenance");
  const position = update.phase ? PHASE_POSITION[update.phase] : undefined;
  return (
    <Paper component="section" variant="outlined" sx={{ p: 2, overflowWrap: "anywhere" }}>
      <Typography component="h2" variant="subtitle1" sx={{ mb: 1 }}>
        {t("phasesTitle", { from: update.fromRelease, to: update.toRelease })}
      </Typography>
      {update.phase && !position ? (
        <Typography variant="body2">
          {/* A select key cannot hold a hyphen, so the revert phases are
              selected by their underscore spelling; the raw name is shown for
              a phase added later. */}
          {t("phaseOther", { phase: update.phase.replaceAll("-", "_"), rawPhase: update.phase })}
        </Typography>
      ) : (
        <Stack component="ol" sx={{ gap: 0.75, m: 0, p: 0, listStyle: "none" }}>
          {PHASE_STEPS.map((step, index) => {
            const state = !position
              ? "waiting"
              : index < position.step || (index === position.step && position.done)
                ? "done"
                : index === position.step
                  ? "active"
                  : "waiting";
            return (
              <Stack
                key={step}
                component="li"
                direction="row"
                sx={{ gap: 1, alignItems: "center" }}
                aria-current={state === "active" ? "step" : undefined}
              >
                {state === "done" ? (
                  <CheckCircleIcon color="success" fontSize="small" />
                ) : state === "active" ? (
                  <CircularProgress size={18} aria-hidden />
                ) : (
                  <PendingIcon color="disabled" fontSize="small" />
                )}
                <Typography variant="body2" sx={{ fontWeight: state === "active" ? 600 : 400 }}>
                  {t("phaseStep", { step, state })}
                </Typography>
              </Stack>
            );
          })}
        </Stack>
      )}
      {!update.phase && (
        <Typography variant="body2" sx={{ mt: 1, color: "text.secondary" }}>
          {t("phaseStarting")}
        </Typography>
      )}
    </Paper>
  );
}

/**
 * The running release: its version, or for a build without one its release
 * and short source revision, and when it was created. Only an answered
 * inspection names the channel; without one, a missing pin is unknown.
 */
export function RunningRelease({ release }: { release: Release | undefined }) {
  const t = useTranslations("adminSystem.maintenance");
  const format = useAdminFormat();
  if (release?.configuredSelector === undefined)
    return <Typography variant="body2">{t("currentReleaseUnknown")}</Typography>;
  if (!release.currentReleaseId)
    return <Typography variant="body2">{t("currentReleaseNone")}</Typography>;
  return (
    <>
      <Typography variant="body2">
        {release.currentVersion
          ? t("currentRelease", { release: release.currentVersion })
          : release.currentSourceRevision
            ? t("currentReleaseBuild", {
                release: release.currentReleaseId,
                sha: release.currentSourceRevision.slice(0, 7),
              })
            : t("currentRelease", { release: release.currentReleaseId })}
      </Typography>
      {release.currentCreatedAt && (
        <Typography variant="caption" sx={{ display: "block", color: "text.secondary" }}>
          {t("currentReleaseCreated", { createdAt: format.timestamp(release.currentCreatedAt) })}
        </Typography>
      )}
    </>
  );
}

/** When the scheduled check last ran, how it ended, its last success and failure, and when it runs next. */
export function UpdateCheckSummary({ status }: { status: AdminSystemStatus }) {
  const t = useTranslations("adminSystem.maintenance");
  const format = useAdminFormat();
  const check = status.lastCheck ?? null;
  return (
    <Stack sx={{ gap: 0.25 }}>
      <Typography variant="body2">
        {status.lastCheckUnreadable
          ? t("lastCheckUnreadable")
          : check
            ? t("lastCheck", { at: format.timestamp(check.at), outcome: check.outcome })
            : t("lastCheckNone")}
      </Typography>
      {check && (
        <Typography variant="body2">
          {check.lastSuccessAt
            ? t("lastSuccess", { at: format.timestamp(check.lastSuccessAt) })
            : t("lastSuccessNever")}
        </Typography>
      )}
      {check?.error && (
        <Typography variant="body2" sx={{ color: "var(--mui-palette-Alert-warningColor)" }}>
          {t("lastFailure", { error: check.error })}
        </Typography>
      )}
      <Typography variant="body2">
        {status.nextCheckAt
          ? t("nextCheck", { at: format.timestamp(status.nextCheckAt) })
          : status.lastCheckUnreadable || status.nextCheckAt === undefined
            ? t("nextCheckUnknown")
            : t("nextCheckOff")}
      </Typography>
    </Stack>
  );
}

/**
 * What the checked candidate is to the running release: its relation or
 * refusal, impacts, whether it migrates the database, and where its notes are.
 */
export function CandidateDetails({
  release,
  compatibility,
}: {
  release: Release;
  /** Whether the candidate can run the installed extensions, shown before the notes. */
  compatibility?: ReactNode;
}) {
  const t = useTranslations("adminSystem.maintenance");
  const current = release.currentVersion ?? release.currentReleaseId ?? "";
  const channel = release.checkedSelector ?? release.configuredSelector ?? "";
  // Impacts and notes describe what an update brings; a candidate not offered as one brings nothing.
  const offered =
    release.relation === undefined ||
    release.relation === "newer" ||
    release.relation === "rebuild";
  const impacts = offered ? (release.availableImpacts ?? []) : [];
  const developmentBuild =
    offered && channel === "main" && release.availableSourceRevision
      ? release.availableSourceRevision
      : null;
  const relation =
    release.relation === "older"
      ? t("slowerChannel", { current, channel })
      : release.relation === "promoted"
        ? t("relationPromoted", {
            current,
            version: release.availableVersion ?? release.availableReleaseId ?? "",
          })
        : release.relation === "rebuild"
          ? t("relationRebuild")
          : null;
  return (
    <Stack sx={{ gap: 1 }}>
      {relation && (
        <Alert severity={release.relation === "older" ? "info" : "success"} sx={{ minWidth: 0 }}>
          {relation}
        </Alert>
      )}
      {release.refusal && release.relation !== "older" && (
        <Alert severity="warning" sx={{ minWidth: 0 }}>
          {release.refusal.message}
        </Alert>
      )}
      {impacts.length > 0 && (
        <Stack
          direction="row"
          useFlexGap
          role="list"
          aria-label={t("impactsLabel")}
          sx={{ gap: 1, flexWrap: "wrap", alignItems: "center" }}
        >
          {impacts.map((impact) =>
            KNOWN_IMPACTS.has(impact) ? (
              <Chip
                key={impact}
                role="listitem"
                size="small"
                color={impact === "breaking" || impact === "operator-action" ? "warning" : "info"}
                variant="outlined"
                label={t("impact", { impact: impact.replaceAll("-", "_") })}
              />
            ) : (
              <Typography key={impact} role="listitem" variant="body2">
                {impact}
              </Typography>
            ),
          )}
        </Stack>
      )}
      {offered && release.migratesDatabase && (
        <Alert severity="warning" sx={{ minWidth: 0 }}>
          {t("migratesDatabase")}
        </Alert>
      )}
      {compatibility}
      {developmentBuild ? (
        <Typography variant="body2">
          {release.currentSourceRevision ? (
            <Link
              href={`${COMPARE_URL}${release.currentSourceRevision}...${developmentBuild}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("developmentBuild", { sha: developmentBuild.slice(0, 7) })}
            </Link>
          ) : (
            t("developmentBuild", { sha: developmentBuild.slice(0, 7) })
          )}
        </Typography>
      ) : (
        offered &&
        (release.availableReleases?.length ?? 0) > 0 && (
          <Box component="nav" aria-label={t("releaseNotesTitle")}>
            <Typography variant="body2">{t("releaseNotesTitle")}</Typography>
            <Stack
              component="ul"
              direction="row"
              useFlexGap
              sx={{ gap: 1.5, flexWrap: "wrap", m: 0, p: 0, listStyle: "none" }}
            >
              {release.availableReleases?.map((version) => (
                <li key={version}>
                  <Link
                    href={`${RELEASES_URL}${version}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    variant="body2"
                  >
                    {version}
                  </Link>
                </li>
              ))}
            </Stack>
          </Box>
        )
      )}
    </Stack>
  );
}

/** The services the PostgreSQL major guard holds at an earlier image. */
export function EngineHolds({ holds }: { holds: NonNullable<AdminSystemStatus["engineHolds"]> }) {
  const t = useTranslations("adminSystem.maintenance");
  if (holds.length === 0) return null;
  return (
    <Alert severity="info" sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
      {holds.map((hold) => (
        <Typography key={hold.serviceId} variant="body2">
          {t("engineHold", {
            service: hold.serviceId,
            image: hold.heldImage,
            found: hold.foundMajors.join(", "),
            major: hold.imageMajor,
          })}
        </Typography>
      ))}
    </Alert>
  );
}

/**
 * While an update is open: only its outcome, **Finish update**, which asks
 * for confirmation, and **Return to <previous release>**, which asks for the
 * typed confirmation.
 */
export function OpenUpdatePanel({
  update,
  heldRoots,
  revertEnvironmentChanged,
  revertVariableNames,
  disabled,
  onFinish,
  finishDialogOpen,
  onFinishDialogChange,
  finishPending,
  finishRejection,
  onRevert,
  revertDialogOpen,
  onRevertDialogChange,
  revertPending,
  revertRejection,
}: {
  update: AdminSystemUpdate;
  heldRoots: number;
  /** Whether `.env` differs from what the configuration the return restores recorded; null when unknown. */
  revertEnvironmentChanged: boolean | null;
  revertVariableNames?: AdminSystemStatus["revertVariableNames"];
  disabled: boolean;
  onFinish: () => void;
  /** Each confirmation dialog stays open until its action is accepted or cancelled. */
  finishDialogOpen: boolean;
  onFinishDialogChange: (open: boolean) => void;
  finishPending: boolean;
  finishRejection?: ReactNode;
  onRevert: () => void;
  revertDialogOpen: boolean;
  onRevertDialogChange: (open: boolean) => void;
  revertPending: boolean;
  revertRejection?: ReactNode;
}) {
  const t = useTranslations("adminSystem.maintenance");
  const tCommon = useTranslations("common");
  const [confirmation, setConfirmation] = useState("");
  const setDialogOpen = onRevertDialogChange;
  const backup = update.backup;
  const returnLabel = t("returnTo", { release: update.fromRelease });
  const finishLabel = t("finishUpdate");
  return (
    <Paper component="section" variant="outlined" sx={{ p: 2, overflowWrap: "anywhere" }}>
      <Stack sx={{ gap: 1.5 }}>
        <Typography component="h2" variant="subtitle1">
          {t("openUpdateTitle", { from: update.fromRelease, to: update.toRelease })}
        </Typography>
        <UpdateOutcomeBanner update={update} />
        {heldRoots > 0 && (
          <Alert severity="warning" sx={{ minWidth: 0 }}>
            {t.rich("heldRoots", { count: heldRoots, code })}
          </Alert>
        )}
        {!backup && (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("noRevertBackup")}
          </Typography>
        )}
        <Stack
          direction={{ xs: "column", sm: "row" }}
          sx={{ gap: 1, "& .MuiButton-root": { whiteSpace: "nowrap" } }}
        >
          <Button
            variant="contained"
            disabled={disabled}
            onClick={() => onFinishDialogChange(true)}
          >
            {finishLabel}
          </Button>
          <Button
            variant="outlined"
            color="error"
            disabled={disabled || !backup}
            onClick={() => {
              setConfirmation("");
              setDialogOpen(true);
            }}
          >
            {returnLabel}
          </Button>
        </Stack>
      </Stack>
      <Dialog
        open={finishDialogOpen}
        onClose={finishPending ? undefined : () => onFinishDialogChange(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>{finishLabel}</DialogTitle>
        <DialogContent>
          <Stack sx={{ gap: 2, pt: 0.5, overflowWrap: "anywhere" }}>
            <Typography variant="body2">
              {t("finishConfirmation", { to: update.toRelease })}
            </Typography>
            {finishRejection}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={finishPending} onClick={() => onFinishDialogChange(false)}>
            {tCommon("cancel")}
          </Button>
          <Button variant="contained" disabled={finishPending} onClick={onFinish}>
            {finishLabel}
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog
        open={revertDialogOpen}
        onClose={revertPending ? undefined : () => setDialogOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>{returnLabel}</DialogTitle>
        <DialogContent>
          <Stack sx={{ gap: 2, pt: 0.5, overflowWrap: "anywhere" }}>
            {backup && (
              <Typography variant="body2">{t("revertBackup", { backup: backup.name })}</Typography>
            )}
            <Typography variant="body2">
              {backup?.createdAt
                ? t("revertConfirmation", { createdAt: backup.createdAt })
                : t("revertConfirmationNoTime", { backup: backup?.name ?? "" })}
            </Typography>
            {revertEnvironmentChanged === true && (
              <Alert severity="warning">
                <AlertTitle>{t("revertEnvironmentTitle")}</AlertTitle>
                {t("revertEnvironment")}
                {!!revertVariableNames?.added.length && (
                  <Typography variant="body2">
                    {t("variablesAdded", { names: revertVariableNames.added.join(", ") })}
                  </Typography>
                )}
                {!!revertVariableNames?.removed.length && (
                  <Typography variant="body2">
                    {t("variablesRemoved", { names: revertVariableNames.removed.join(", ") })}
                  </Typography>
                )}
              </Alert>
            )}
            {revertEnvironmentChanged === null && (
              <Alert severity="warning">
                <AlertTitle>{t("revertEnvironmentUnknownTitle")}</AlertTitle>
                {t("revertEnvironmentUnknown")}
              </Alert>
            )}
            {revertRejection}
            <TextField
              autoFocus
              label={t("typeToContinue", { phrase: ADMIN_SYSTEM_REVERT_CONFIRMATION })}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              fullWidth
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={revertPending} onClick={() => setDialogOpen(false)}>
            {tCommon("cancel")}
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={revertPending || confirmation !== ADMIN_SYSTEM_REVERT_CONFIRMATION}
            onClick={onRevert}
          >
            {returnLabel}
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
