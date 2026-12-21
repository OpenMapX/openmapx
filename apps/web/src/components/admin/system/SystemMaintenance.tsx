"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";

import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { ApiClient } from "@openmapx/core";
import { getAdminSystemStatus, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import type { AdminSystemImage, AdminSystemUpdate } from "@openmapx/core/api-contracts";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { ErrorState } from "../shared/ErrorState";
import { HostCommand } from "../shared/HostCommand";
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

/** Updates are observed here. The operator runs the commands on the host. */
const code = (chunks: ReactNode) => <code>{chunks}</code>;

/** The admin system status the Updates page reads, cached once per API origin. */
function systemStatusQueryOptions(client: ApiClient, apiUrl: string) {
  return queryOptions({
    queryKey: ["admin", "system", apiUrl],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(await getAdminSystemStatus({ client, signal })),
  });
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
  if (image.status === "up-to-date") return <Typography variant="body2">{label}</Typography>;
  if (image.status === "not-running") return <Chip label={label} />;
  return <Chip color="warning" variant="outlined" label={label} />;
}

export function SystemMaintenance() {
  const t = useTranslations("adminSystem.maintenance");
  const { apiUrl, client } = useActivityClient();
  const statusQuery = useQuery({
    ...systemStatusQueryOptions(client, apiUrl),
    // Keep checking after a temporary failure to inspect the launcher.
    refetchInterval: (query) =>
      query.state.data?.update?.hostAttempt === "unverified" ||
      isUpdateRunning(query.state.data?.update)
        ? 5_000
        : false,
  });

  const status = statusQuery.data;
  const release = status?.release;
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
  const driftCount = status?.drift?.count ?? 0;
  // An extension is named once however many of its components cannot run.
  const incompatibleExtensionNames = [
    ...new Set(
      (release?.availableIncompatibleExtensions ?? []).map(
        (entry) => entry.extensionId ?? entry.id,
      ),
    ),
  ];

  const routine = !updateOpen && !updating && !hostHeld && !updateUnreadable;
  return (
    <Stack sx={{ gap: 2, overflowWrap: "anywhere" }}>
      {statusQuery.isError && (
        <>
          <ErrorState message={t("loadFailed")} onRetry={() => statusQuery.refetch()} />
          <Typography variant="body2">{t("offlineStatus")}</Typography>
          <HostCommand command="openmapx update status" />
          {!status && <Typography variant="body2">{t.rich("hostCliHint", { code })}</Typography>}
        </>
      )}
      {status && !status.deployment.maintenanceReady && (
        <Alert severity="warning" sx={{ minWidth: 0 }}>
          <AlertTitle>{t("hostUnavailableTitle")}</AlertTitle>
          <Typography variant="body2">{t("hostUnavailable")}</Typography>
          {routine && <Typography variant="body2">{t.rich("hostCliHint", { code })}</Typography>}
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

      {update && updating && (
        <>
          <UpdatePhases update={update} />
          <HostCommand command="openmapx update status" />
        </>
      )}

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

      {status && routine && (
        <Box
          id="release-selector"
          component="section"
          sx={{
            overflowWrap: "anywhere",
            display: "flex",
            flexDirection: "column",
            gap: 1,
          }}
        >
          <Typography component="h2" variant="subtitle1">
            {hostCandidate && release?.currentReleaseId && release.configuredSelector !== undefined
              ? t("availableRelease", {
                  current: release.currentVersion ?? release.currentReleaseId,
                  checked: release.availableVersion ?? hostCandidate.releaseId,
                })
              : t("releaseSelection")}
          </Typography>
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 20rem), 1fr))",
              gap: 1.5,
            }}
          >
            <Box sx={{ color: "text.secondary" }}>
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
          {hostCandidate ? (
            <HostApplySteps releaseId={hostCandidate.releaseId} digest={hostCandidate.digest} />
          ) : (
            status.deployment.maintenanceReady && (
              <Box>
                <Typography variant="body2">{t("hostCheck")}</Typography>
                <HostCommand command="openmapx update check" />
              </Box>
            )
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
            {!hostCandidate && release?.availableDigest && (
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
        </Box>
      )}
      {status && routine && (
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
            </Stack>
          }
        >
          <TableContainer>
            <Table
              sx={{
                "& th, & td": { px: 1, overflowWrap: "anywhere" },
                tableLayout: "fixed",
                "& .MuiChip-root": { maxWidth: "100%", height: "auto" },
                "& .MuiChip-label": { whiteSpace: "normal" },
                "@media(max-width:750px)": {
                  "& tbody, & tr, & td": { display: "block" },
                  "& tr": { py: 1, borderBottom: 1, borderColor: "divider" },
                  "& td": { border: 0, py: 0.25 },
                  "& thead": {
                    position: "absolute",
                    clipPath: "inset(50%)",
                    width: 1,
                    height: 1,
                    overflow: "hidden",
                  },
                },
              }}
            >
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
                      <Box
                        component="span"
                        sx={{ display: "none", "@media(max-width:750px)": { display: "inline" } }}
                      >
                        {t("running")} ·{" "}
                      </Box>
                      {digest(image.runningImageId)}
                    </TableCell>
                    <TableCell sx={{ fontFamily: "monospace" }}>
                      <Box
                        component="span"
                        sx={{ display: "none", "@media(max-width:750px)": { display: "inline" } }}
                      >
                        {t("downloaded")} ·{" "}
                      </Box>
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
