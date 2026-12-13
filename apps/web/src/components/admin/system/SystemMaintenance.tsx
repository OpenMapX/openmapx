"use client";

import RefreshIcon from "@mui/icons-material/Refresh";
import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import LinearProgress from "@mui/material/LinearProgress";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import { type ApiClient, isApiClientError } from "@openmapx/core";
import {
  ApiContractError,
  checkAdminSystemUpdates,
  getAdminSystemStatus,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type { AdminSystemImage, AdminSystemUpdate } from "@openmapx/core/api-contracts";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  createContext,
  type PropsWithChildren,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { AdminJobLink } from "@/components/admin/activity/AdminJobLink";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { useAdminDraftAuthority } from "@/lib/admin/AdminDraftProvider";
import { useAdminObservedJobs, useOptionalAdminJobRegistration } from "@/lib/admin/adminJobEffects";
import { AdminRequestError, adminErrorText } from "@/lib/admin/adminRequestError";
import {
  activityJobQueryOptions,
  hasUnresolvedJobObservation,
  useActivityClient,
} from "../activity/activityQueries";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useAdminToast } from "../shared/AdminToast";
import { ErrorState } from "../shared/ErrorState";
import {
  CandidateDetails,
  EngineHolds,
  HostApplySteps,
  OpenUpdatePanel,
  offersUpdate,
  RunningRelease,
  UpdateCheckSummary,
  UpdateOutcomeBanner,
  UpdatePhases,
} from "./UpdateState";

/**
 * The only host action the Updates page starts is a check. Applying, finishing
 * and reverting an update and converging services belong to the host operator;
 * the page shows their status and the fixed host commands for them.
 */
const CHECK_KIND = "maintenance:updates/check";
const code = (chunks: ReactNode) => <code>{chunks}</code>;

/** The admin system status the Updates page reads, cached once per API origin. */
function systemStatusQueryOptions(client: ApiClient, apiUrl: string) {
  return queryOptions({
    queryKey: ["admin", "system", apiUrl],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(await getAdminSystemStatus({ client, signal })),
  });
}

interface TrackedJob {
  id: string;
  label: string;
}

/**
 * A check the API refused before any job existed; nothing is tracked or polled for it.
 * `until` is the server-declared retry deadline (epoch ms) while the check must wait.
 */
interface CheckRejection {
  status: number | null;
  /** A 409 that names the active job, as opposed to other conflicts such as unavailable host control. */
  busy: boolean;
  message: string;
  retrySeconds: number | null;
  until: number | null;
}

const MAX_RETRY_SECONDS = 3_600;

class SubmissionError extends AdminRequestError {
  constructor(
    detail: string | null,
    readonly status: number | null,
    readonly retrySeconds: number | null,
    readonly busy: boolean,
  ) {
    super(detail);
  }
}

function boundedSeconds(seconds: number): number | null {
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= MAX_RETRY_SECONDS
    ? Math.ceil(seconds)
    : null;
}

/** What the reader can do about a refused check, as the `rejection` message's select code. */
function rejectionHint(rejection: CheckRejection): "wait" | "retry" | "busy" | "host" {
  if (rejection.until && rejection.retrySeconds) return "wait";
  if (rejection.status !== 409) return "retry";
  return rejection.busy ? "busy" : "host";
}

/** A refused admission keeps the server's reason, its declared wait and whether a job is active. */
function submissionError(error: unknown): unknown {
  if (!isApiClientError(error) && !(error instanceof ApiContractError)) return error;
  const payload = isApiClientError(error)
    ? (error.payload as { error?: unknown; jobId?: unknown } | null)
    : null;
  const retryAfter = isApiClientError(error) ? error.retryAfterSeconds : null;
  return new SubmissionError(
    typeof payload?.error === "string" ? payload.error : null,
    error.status,
    error.status === 429 && retryAfter !== null ? boundedSeconds(retryAfter) : null,
    error.status === 409 && typeof payload?.jobId === "string",
  );
}

// A live host apply keeps the guard open to block unrelated host changes.
function isUpdateRunning(update: AdminSystemUpdate | null | undefined): boolean {
  return Boolean(
    update &&
      (update.hostAttempt === "running" ||
        (!update.hostAttempt && !update.open && update.outcome === null)),
  );
}

function digest(value: string | null): string {
  if (!value) return "—";
  return value.replace(/^sha256:/, "").slice(0, 12);
}

function ImageStatusChip({ image }: { image: AdminSystemImage }) {
  const t = useTranslations("adminSystem.maintenance");
  const label = t("imageStatus", { status: image.status.replaceAll("-", "_") });
  if (image.status === "update-available") return <Chip color="warning" label={label} />;
  if (image.status === "up-to-date")
    return <Chip color="success" variant="outlined" label={label} />;
  if (image.status === "not-running") return <Chip label={label} />;
  return <Chip color="warning" variant="outlined" label={label} />;
}

function useMaintenanceState() {
  const [trackedJob, setTrackedJob] = useState<TrackedJob | null>(null);
  const [rejection, setRejection] = useState<CheckRejection | null>(null);
  const [pending, setPending] = useState(0);
  return { trackedJob, setTrackedJob, rejection, setRejection, pending, setPending };
}
const MaintenanceContext = createContext<ReturnType<typeof useMaintenanceState> | null>(null);
function MaintenanceStateProvider({ children }: PropsWithChildren) {
  const state = useMaintenanceState();
  return <MaintenanceContext.Provider value={state}>{children}</MaintenanceContext.Provider>;
}
/** Keeps a running check followed while the admin visits other pages, per API origin and session. */
export function SystemMaintenanceProvider({ children }: PropsWithChildren) {
  const { apiUrl } = useEnv();
  const { generation } = useAdminDraftAuthority();
  return (
    <MaintenanceStateProvider key={`${apiUrl}:${generation}`}>{children}</MaintenanceStateProvider>
  );
}

/** The Updates page body: release and update status, the update check and the host's next steps. */
export function SystemMaintenance() {
  const t = useTranslations("adminSystem.maintenance");
  const tShared = useTranslations("adminShared");
  const { apiUrl, client } = useActivityClient();
  const queryClient = useQueryClient();
  const register = useOptionalAdminJobRegistration();
  const showToast = useAdminToast();
  const local = useMaintenanceState();
  const shared = useContext(MaintenanceContext) ?? local;
  const { setTrackedJob, rejection, setRejection, pending, setPending } = shared;
  const observed = useAdminObservedJobs();
  const accepted = observed.find((job) => !job.settled && job.kind === CHECK_KIND);
  const trackedJob =
    shared.trackedJob ?? (accepted ? { id: accepted.jobId, label: accepted.label } : null);

  const until = rejection?.until;
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(
      () =>
        setRejection((current) =>
          current?.until === until ? { ...current, until: null } : current,
        ),
      Math.max(0, until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [until, setRejection]);

  const statusQuery = useQuery({
    ...systemStatusQueryOptions(client, apiUrl),
    // Keep checking after a temporary failure to inspect the launcher.
    refetchInterval: (query) =>
      trackedJob ||
      query.state.data?.update?.hostAttempt === "unverified" ||
      isUpdateRunning(query.state.data?.update)
        ? 5_000
        : false,
  });

  const jobQuery = useQuery({
    ...activityJobQueryOptions(client, apiUrl, trackedJob?.id, "application"),
    refetchInterval: trackedJob ? 3_000 : false,
    retry: true,
  });

  useEffect(() => {
    const job = jobQuery.data;
    if (
      !trackedJob ||
      !job ||
      !["succeeded", "failed", "cancelled"].includes(job.status) ||
      hasUnresolvedJobObservation(job.result)
    )
      return;
    if (job.status === "succeeded") showToast(t("jobCompleted", { label: trackedJob.label }));
    else
      showToast(
        job.error ||
          t("jobEnded", {
            label: trackedJob.label,
            statusLabel: tShared("jobStatusLabel", { status: job.status }),
          }),
        "error",
      );
    void queryClient.invalidateQueries({ queryKey: ["admin", "system"] });
    void queryClient.invalidateQueries({ queryKey: ["admin", "jobs"] });
    setTrackedJob(null);
  }, [jobQuery.data, queryClient, showToast, t, tShared, trackedJob, setTrackedJob]);

  const checkLabel = t("checkJob");
  const check = useMutation({
    // A check is never repeated automatically, whatever the client defaults are.
    retry: false,
    mutationFn: async () => {
      let result: { jobId: string };
      try {
        result = unwrapAdminResponse(await checkAdminSystemUpdates(undefined, { client }));
      } catch (error) {
        throw submissionError(error);
      }
      register?.({
        client,
        apiUrl,
        jobId: result.jobId,
        label: checkLabel,
        kind: CHECK_KIND,
        returnTo: "/admin/system/updates",
        onSettled: () => queryClient.invalidateQueries({ queryKey: ["admin", "system", apiUrl] }),
      });
      const job = { id: result.jobId, label: checkLabel };
      setTrackedJob(job);
      return job;
    },
    onMutate: () => {
      setPending((count) => count + 1);
      setRejection(null);
    },
    onSettled: () => setPending((count) => Math.max(0, count - 1)),
    onSuccess: (job) => showToast(t("jobQueued", { label: job.label })),
    onError: (error) => {
      const submission = error instanceof SubmissionError ? error : null;
      const message = adminErrorText(
        error,
        submission?.status === 429 ? t("tooManyRequests") : t("queueFailed", { label: checkLabel }),
      );
      const retrySeconds = submission?.retrySeconds ?? null;
      setRejection({
        status: submission?.status ?? null,
        busy: submission?.busy ?? false,
        message,
        retrySeconds,
        until: retrySeconds ? Date.now() + retrySeconds * 1000 : null,
      });
      showToast(message, "error");
    },
  });

  const status = statusQuery.data;
  const release = status?.release;
  const progress = jobQuery.data?.progress ?? 0;
  const trackedStatus = jobQuery.data?.status ?? "queued";
  const updateCount = status?.images.filter((image) => image.updateAvailable).length ?? 0;
  const update = status?.update ?? null;
  const updating = isUpdateRunning(update);
  const hostHeld =
    update?.hostAttempt === "unverified" || (update?.hostAttempt === "stopped" && !update.open);
  const updateOpen = Boolean(update?.open && !updating && !hostHeld);
  const updateUnreadable = Boolean(status?.lastUpdateUnreadable);
  // The host can apply a checked release that brings changes and that nothing refuses.
  const hostCandidate =
    release?.availableReleaseId &&
    release.availableDigest &&
    offersUpdate(release) &&
    !release.refusal &&
    !updating &&
    !hostHeld &&
    !updateUnreadable &&
    (updateCount > 0 || release.availableReleaseId !== release.currentReleaseId)
      ? { releaseId: release.availableReleaseId, digest: release.availableDigest }
      : null;
  const checking = Boolean(trackedJob || pending || check.isPending);
  const driftCount = status?.drift?.count ?? 0;
  // An extension is named once however many of its components cannot run.
  const incompatibleExtensionNames = [
    ...new Set(
      (release?.availableIncompatibleExtensions ?? []).map(
        (entry) => entry.extensionId ?? entry.id,
      ),
    ),
  ];

  if (statusQuery.isError) {
    return <ErrorState message={t("loadFailed")} onRetry={() => statusQuery.refetch()} />;
  }

  return (
    <Stack sx={{ gap: 2 }}>
      {status && !status.deployment.maintenanceReady && (
        <Alert severity="warning" sx={{ minWidth: 0 }}>
          <AlertTitle>{t("hostUnavailableTitle")}</AlertTitle>
          <Typography variant="body2">{t("hostUnavailable")}</Typography>
          <Typography variant="body2">{t.rich("hostCliHint", { code })}</Typography>
        </Alert>
      )}

      {updateUnreadable && (
        <Alert severity="warning" sx={{ minWidth: 0 }}>
          <AlertTitle>{t("updateUnreadableTitle")}</AlertTitle>
          {t.rich("updateUnreadable", { code })}
        </Alert>
      )}

      {update && updateOpen && (
        <OpenUpdatePanel
          update={update}
          heldRoots={status?.heldRoots?.length ?? 0}
          revertEnvironmentChanged={status?.revertEnvironmentChanged ?? null}
          revertVariableNames={status?.revertVariableNames}
        />
      )}

      {update && updating && <UpdatePhases update={update} />}

      {update && hostHeld && (
        <Alert severity="warning" sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
          <AlertTitle>{t("hostHeld")}</AlertTitle>
          <Typography variant="body2">{t.rich("hostHeldStatus", { code })}</Typography>
          {update.hostAttempt === "stopped" && (
            <Typography variant="body2">{t.rich("hostHeldFinish", { code })}</Typography>
          )}
        </Alert>
      )}
      {update && !updateOpen && !updating && !hostHeld && update.outcome && (
        <>
          <UpdateOutcomeBanner update={update} />
          {update.outcome === "committed" && (
            <Typography variant="body2">{t.rich("dataLinkHint", { code })}</Typography>
          )}
        </>
      )}

      {!updateOpen && !hostHeld && (
        <Paper
          id="release-selector"
          component="section"
          variant="outlined"
          sx={{
            p: 2,
            overflowWrap: "anywhere",
            display: "flex",
            flexDirection: "column",
            gap: 1,
          }}
        >
          <Typography component="h2" variant="subtitle1">
            {t("releaseSelection")}
          </Typography>
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 20rem), 1fr))",
              gap: 1.5,
            }}
          >
            <Box>
              <Typography variant="body2">
                {release?.configuredSelector === undefined
                  ? t("configuredChannelUnknown")
                  : t("configuredChannel", { channel: release.configuredSelector })}
              </Typography>
              <RunningRelease release={release} />
              <Typography variant="body2">
                {release?.configuredSelector === undefined
                  ? t("checkedReleaseUnknown")
                  : release.availableReleaseId
                    ? t("checkedRelease", { release: release.availableReleaseId })
                    : t("checkedReleaseNone")}
              </Typography>
            </Box>
            {status && <UpdateCheckSummary status={status} />}
          </Box>
          {release && (
            <CandidateDetails
              release={release}
              compatibility={
                /* Without published protocol numbers the answer is unknown, never "compatible". */
                release.availableReleaseId &&
                (!release.availableExtensionProtocols ? (
                  <Typography variant="body2" sx={{ color: "text.secondary" }}>
                    {t("extensionCompatibilityUnknown")}
                  </Typography>
                ) : (
                  incompatibleExtensionNames.length > 0 && (
                    <Alert severity="warning">
                      {t("incompatibleExtensions", {
                        count: incompatibleExtensionNames.length,
                        names: incompatibleExtensionNames.join(", "),
                      })}
                    </Alert>
                  )
                ))
              }
            />
          )}
          {status?.drift === null && (
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("driftUnknown")}
            </Typography>
          )}
          {!updating && driftCount > 0 && (
            <Box>
              <Typography variant="body2">{t("driftCount", { count: driftCount })}</Typography>
              <Typography variant="body2">{t.rich("convergeHint", { code })}</Typography>
            </Box>
          )}
          {status?.environmentChanged && (
            <Typography variant="body2">{t("environmentChanged")}</Typography>
          )}
          {status?.engineHolds && <EngineHolds holds={status.engineHolds} />}
          <Box
            component="details"
            sx={{ minWidth: 0, borderTop: 1, borderColor: "divider", pt: 1 }}
          >
            <Typography
              component="summary"
              variant="body2"
              sx={{ cursor: "pointer", fontWeight: 600, py: 1 }}
            >
              {t("releaseDetails")}
            </Typography>
            {release?.availableDigest && (
              <Typography
                variant="caption"
                sx={{ display: "block", mb: 1, fontFamily: "monospace", overflowWrap: "anywhere" }}
              >
                {t("manifest", { digest: release.availableDigest })}
              </Typography>
            )}
            <Typography variant="body2" sx={{ color: "text.secondary", maxWidth: "76ch" }}>
              {t("releaseSelectionHelp")}
            </Typography>
          </Box>
        </Paper>
      )}

      {!updateOpen && hostCandidate && (
        <HostApplySteps releaseId={hostCandidate.releaseId} digest={hostCandidate.digest} />
      )}

      {rejection && (
        <Alert severity="warning" sx={{ minWidth: 0 }}>
          <AlertTitle>{t("notQueued", { label: checkLabel })}</AlertTitle>
          {t("rejection", {
            message: rejection.message.replace(/[.\s]+$/, ""),
            hint: rejectionHint(rejection),
            seconds: rejection.retrySeconds ?? 0,
          })}
        </Alert>
      )}

      {trackedJob && (
        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <Stack direction="row" sx={{ alignItems: "center", gap: 1, mb: 1 }}>
            <Typography variant="body2" sx={{ fontWeight: 600, flexGrow: 1 }}>
              {trackedJob.label}
              <AdminJobLink id={trackedJob.id} source="application" />
            </Typography>
            <Chip
              label={tShared("jobStatusLabel", { status: trackedStatus })}
              color="primary"
              variant="outlined"
            />
          </Stack>
          <LinearProgress
            variant={progress > 0 ? "determinate" : "indeterminate"}
            value={progress}
          />
        </Paper>
      )}

      {!updateOpen && (
        <AdminTableSurface
          title={t("applicationTitle")}
          description={t("applicationDescription")}
          toolbar={
            <Stack
              direction={{ xs: "column", sm: "row" }}
              sx={{
                gap: 1,
                alignItems: { sm: "center" },
                flexWrap: "wrap",
                justifyContent: "flex-end",
                // German labels are long; keep each action on one line and wrap between them.
                "& .MuiButton-root": { whiteSpace: "nowrap" },
              }}
            >
              {updateCount > 0 && (
                <Chip color="warning" label={t("updatesAvailable", { count: updateCount })} />
              )}
              <Button
                variant="outlined"
                startIcon={<RefreshIcon />}
                disabled={
                  checking ||
                  !status?.deployment.maintenanceReady ||
                  updating ||
                  hostHeld ||
                  Boolean(rejection?.until)
                }
                onClick={() => check.mutate()}
              >
                {t("checkNow")}
              </Button>
            </Stack>
          }
        >
          <TableContainer>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell>{t("component")}</TableCell>
                  <TableCell>{t("image")}</TableCell>
                  <TableCell>{t("running")}</TableCell>
                  <TableCell>{t("downloaded")}</TableCell>
                  <TableCell>{t("status")}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {(status?.images ?? []).map((image) => (
                  <TableRow key={image.id} hover>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {image.name}
                      </Typography>
                      <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        {t("imageIdentity", { id: image.id, state: image.containerState })}
                      </Typography>
                    </TableCell>
                    <TableCell sx={{ fontFamily: "monospace" }}>{image.image ?? "—"}</TableCell>
                    <TableCell sx={{ fontFamily: "monospace" }}>
                      {digest(image.runningImageId)}
                    </TableCell>
                    <TableCell sx={{ fontFamily: "monospace" }}>
                      {digest(image.localImageId)}
                    </TableCell>
                    <TableCell>
                      <ImageStatusChip image={image} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </AdminTableSurface>
      )}
    </Stack>
  );
}
