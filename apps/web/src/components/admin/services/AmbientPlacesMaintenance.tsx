"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";

import FormControlLabel from "@mui/material/FormControlLabel";
import LinearProgress from "@mui/material/LinearProgress";

import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { createApiClient } from "@openmapx/core";
import {
  AMBIENT_GERMANY_REGION,
  AMBIENT_PLANET_REGION,
  type AmbientRegion,
  validateAmbientRegion,
} from "@openmapx/core/ambient-places";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { AmbientPlacesStatus } from "@openmapx/core/api-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { useAdminToast } from "../shared/AdminToast";

type AmbientMutation =
  | { action: "build"; body: Omit<AmbientRegion, "bounds"> & { bounds: readonly number[] } }
  | { action: "resume" | "discard"; body: { generation: string } }
  | { action: "enabled"; body: { enabled: boolean } }
  | { action: "rollback"; body: Record<string, never> };

export function AmbientPlacesMaintenance({ apiUrl }: { apiUrl: string }) {
  const t = useTranslations("adminServices");
  const format = useAdminFormat();
  const toast = useAdminToast();
  const client = useQueryClient();
  const apiClient = useMemo(
    () => createApiClient({ baseUrl: apiUrl, credentials: "include" }),
    [apiUrl],
  );
  const [confirm, setConfirm] = useState<"rollback" | "discard" | null>(null);
  /** The candidate the question is about, in case a refresh brings another one. */
  const [discarding, setDiscarding] = useState("");
  const [name, setName] = useState("Aachen");
  const [bounds, setBounds] = useState([5.9, 50.65, 6.3, 50.95]);
  const [coverage, setCoverage] = useState("regional");
  const country = coverage === "germany";
  const planet = coverage === "planet";
  const queryKey = ["admin", "ambient-places", apiUrl, "status"];
  const query = useQuery<AmbientPlacesStatus>({
    queryKey,
    queryFn: async ({ signal }) =>
      sdk.unwrapAdminResponse(
        await sdk.getApiAdminAmbientPlacesStatus({ client: apiClient, signal }),
      ),
    refetchInterval: (q) => (q.state.data?.building ? 2000 : 60_000),
  });
  const operation = useMutation({
    mutationFn: async (input: AmbientMutation) => {
      const options = { client: apiClient };
      const response = await (() => {
        switch (input.action) {
          case "build":
            return sdk.postApiAdminAmbientPlacesBuild(validateAmbientRegion(input.body), options);
          case "resume":
            return sdk.postApiAdminAmbientPlacesResume(input.body, options);
          case "discard":
            return sdk.postApiAdminAmbientPlacesDiscard(input.body, options);
          case "enabled":
            return sdk.postApiAdminAmbientPlacesEnabled(input.body, options);
          case "rollback":
            return sdk.postApiAdminAmbientPlacesRollback(options);
        }
      })();
      return sdk.unwrapAdminResponse(response);
    },
    onSuccess: (_result, variables) => {
      toast(
        ["build", "resume"].includes(variables.action)
          ? t("publicationQueued")
          : t("publicationUpdated"),
      );
      setConfirm(null);
      void client.invalidateQueries({ queryKey });
    },
  });
  const status = query.data;
  const active = status?.active;
  const candidate = status?.candidate;
  const busy = operation.isPending || Boolean(status?.building);
  return (
    <Box
      component="section"
      sx={{ borderTop: 1, borderColor: "divider", pt: 2, overflowWrap: "anywhere" }}
    >
      <Stack sx={{ gap: 1.5 }}>
        <Box>
          <Typography component="h2" variant="subtitle1">
            {t("nearbyPlacesOnTheMap")}
          </Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("publishPlanetGermanyOrA")}
          </Typography>
        </Box>
        {(query.isLoading || busy) && <LinearProgress aria-label={t("nearbyPlacesOnTheMap")} />}
        {operation.error && !confirm && (
          <Alert severity="error">
            {adminErrorText(operation.error, t("serviceRequestFailed"))}
          </Alert>
        )}
        {query.error && (
          <Alert severity="error">{adminErrorText(query.error, t("serviceRequestFailed"))}</Alert>
        )}
        {status?.lastError && <Alert severity="error">{status.lastError}</Alert>}
        {status?.building && status.progress && (
          <Alert severity="info">
            {status.progress.phase === "osm"
              ? t("preparingOsmPlaces")
              : status.progress.phase === "overture"
                ? t("preparingOvertureGaps")
                : t("validatingSnapshot")}
            {" · "}
            {t("processedSourceRows", {
              count: status.progress.processed,
            })}
            {" · "}
            {t("stagedPlaces", {
              count: status.progress.placeCount,
            })}
          </Alert>
        )}
        {status?.candidate && !status.building && (
          <Alert severity="warning">
            {t("interruptedPlanetCandidate", {
              processed: status.candidate.checkpoint.processed,
              places: status.candidate.checkpoint.placeCount,
            })}
          </Alert>
        )}
        {status && (
          <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", alignItems: "baseline" }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {active ? t("placeCount", { count: active.placeCount }) : t("notPublished")}
            </Typography>
            {active && (
              <>
                <Typography variant="body2">
                  {active.enabled ? t("visible") : t("disabledOrOutOfDate")}
                </Typography>
                <Typography variant="body2">
                  {active.sources.overture ? t("osmOverture") : t("osmOnly")}
                </Typography>
                <Typography variant="body2">
                  {t("policyVersion", { version: active.policyVersion })}
                </Typography>
                <Typography variant="body2">
                  {active.region.coverage === "planet"
                    ? t("planetCoverage")
                    : active.region.coverage === "germany"
                      ? t("germanyCoverage")
                      : t("regionalCoverage")}
                </Typography>
              </>
            )}
          </Stack>
        )}
        {status?.lastError && active?.enabled && (
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {t("ambientStillPublished", {
              name: active.region.name,
              when: format.timestamp(active.publishedAt),
            })}
          </Typography>
        )}
        {active && (
          <Box>
            <Typography variant="body2">
              {t("publishedSnapshot", {
                name: active.region.name,
                publishedAt: format.dateTime(active.publishedAt),
              })}
            </Typography>
            <Typography variant="caption" sx={{ display: "block", overflowWrap: "anywhere" }}>
              {t("generation", { generation: active.generation })}
            </Typography>
            <Typography variant="caption" sx={{ display: "block" }}>
              {t("osmSnapshot", {
                epoch: active.sources.osm.epoch,
                count: active.sources.osm.count,
                publishedAt: format.dateTime(active.sources.osm.publishedAt),
              })}
            </Typography>
            {active.sources.overture && (
              <Typography variant="caption" sx={{ display: "block" }}>
                {t("overtureSnapshot", {
                  release: active.sources.overture.release,
                  count: active.sources.overture.count,
                  publishedAt: format.dateTime(active.sources.overture.publishedAt),
                })}
              </Typography>
            )}
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {t("snapshotDatesDescribeImportedData")}
            </Typography>
          </Box>
        )}
        {status?.previous && (
          <Typography variant="caption" sx={{ overflowWrap: "anywhere" }}>
            {t("previousGeneration", { previous: status.previous })}
          </Typography>
        )}
        <RadioGroup
          row
          aria-label={t("coverage")}
          value={coverage}
          onChange={(event) => setCoverage(event.target.value)}
        >
          <FormControlLabel
            value="regional"
            control={<Radio />}
            label={t("customRegion")}
            disabled={busy}
          />
          <FormControlLabel
            value="germany"
            control={<Radio />}
            label={t("germany")}
            disabled={busy}
          />
          <FormControlLabel
            value="planet"
            control={<Radio />}
            label={t("planet")}
            disabled={busy}
          />
        </RadioGroup>
        {!planet && !country && (
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {t("customRegionLimits")}
          </Typography>
        )}
        {planet ? (
          <Alert severity="info">{t("prepareTheFullPlanetOsm")}</Alert>
        ) : country ? (
          <Alert severity="info">{t("prepareTheCompleteEuropeGermany")}</Alert>
        ) : (
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: {
                xs: "1fr 1fr",
                md: "minmax(9rem,2fr) repeat(4, minmax(0,1fr))",
              },
              gap: 1.25,
              "& > :first-of-type": { gridColumn: { xs: "1 / -1", md: "auto" } },
            }}
          >
            <TextField
              label={t("regionName")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              size="small"
              disabled={busy}
            />
            {[t("west"), t("south"), t("east"), t("north")].map((label, i) => (
              <TextField
                key={label}
                label={label}
                type="number"
                value={bounds[i]}
                onChange={(e) =>
                  setBounds((b) => b.map((v, j) => (i === j ? Number(e.target.value) : v)))
                }
                size="small"
                disabled={busy}
                slotProps={{ htmlInput: { step: 0.01 } }}
              />
            ))}
          </Box>
        )}
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {planet
            ? t("planetPresetInstalledSourceCoverage")
            : country
              ? t("germanyPresetInstalledSourceCoverage")
              : null}{" "}
          {t("ambientSourceRequirements")}
        </Typography>
        <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
          <Button
            variant="contained"
            disabled={busy || Boolean(status?.candidate)}
            onClick={() =>
              operation.mutate({
                action: "build",
                body: planet
                  ? AMBIENT_PLANET_REGION
                  : country
                    ? AMBIENT_GERMANY_REGION
                    : { name, bounds },
              })
            }
          >
            {planet
              ? t("publishPlanetSnapshot")
              : country
                ? t("publishGermanySnapshot")
                : t("publishMapSnapshot")}
          </Button>
          <Button
            disabled={busy || !active}
            onClick={() =>
              operation.mutate({ action: "enabled", body: { enabled: !active?.enabled } })
            }
          >
            {active?.enabled ? t("disable") : t("enable")}
          </Button>
          <Button disabled={busy || !status?.previous} onClick={() => setConfirm("rollback")}>
            {t("rollBack")}
          </Button>
          {candidate && (
            <>
              <Button
                disabled={busy}
                onClick={() =>
                  operation.mutate({
                    action: "resume",
                    body: { generation: candidate.generation },
                  })
                }
              >
                {t("resumePlanetBuild")}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setDiscarding(candidate.generation);
                  setConfirm("discard");
                }}
              >
                {t("discardCandidate")}
              </Button>
            </>
          )}
          <Button disabled={busy} onClick={() => void client.invalidateQueries({ queryKey })}>
            {t("refresh")}
          </Button>
        </Stack>
      </Stack>
      <ConfirmDialog
        open={confirm !== null}
        confirmColor="warning"
        error={
          operation.error && operation.variables.action === confirm
            ? adminErrorText(operation.error, t("serviceRequestFailed"))
            : null
        }
        title={
          confirm === "discard" ? t("discardUnpublishedPlanetCandidate") : t("rollBackNearbyPlaces")
        }
        message={
          confirm === "discard"
            ? `${t("theSavedCandidateAndIts")} (${discarding})`
            : t("theMapWillUseThe")
        }
        confirmLabel={confirm === "discard" ? t("discard") : t("rollBack")}
        loading={operation.isPending}
        onConfirm={() => {
          if (confirm === "discard") {
            operation.mutate({ action: "discard", body: { generation: discarding } });
          } else operation.mutate({ action: "rollback", body: {} });
        }}
        onCancel={() => {
          operation.reset();
          setConfirm(null);
        }}
      />
    </Box>
  );
}
