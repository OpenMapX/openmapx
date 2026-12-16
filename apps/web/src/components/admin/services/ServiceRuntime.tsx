"use client";

import RefreshIcon from "@mui/icons-material/Refresh";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { ApiClientError } from "@openmapx/core";
import type {
  AdminServiceDetail,
  AdminServiceDrift,
  AdminServiceStatus,
} from "@openmapx/core/api-contracts";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { useServiceStats } from "@/hooks/useServices";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useNow } from "@/lib/useNow";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { CompactAlert } from "../shared/CompactAlert";
import { MetaRow } from "../shared/MetaRow";

/** States in which a service has no running container to measure. */
const WITHOUT_CONTAINER: ReadonlySet<AdminServiceStatus> = new Set([
  "not-running",
  "exited",
  "created",
]);

/** How often the ages on screen ("2 minutes ago") are worded again. */
const AGE_TICK_MS = 15_000;

/**
 * The `coordinator` message argument: a start leaves a running Data Manager in
 * place, so its host command is `openmapx system converge` instead.
 */
export const coordinatorArg = (serviceId: string) => String(serviceId === "data-manager");

/**
 * How the container differs from the current configuration. A current
 * container, or one whose drift is not known, shows nothing.
 */
export function ServiceDriftChip({
  drift,
  serviceId,
}: {
  drift: AdminServiceDrift | null;
  serviceId: string;
}) {
  const t = useTranslations("adminServices.runtime");
  if (!drift || drift === "current") return null;
  const hint = t("driftHint", { drift, serviceId, coordinator: coordinatorArg(serviceId) });
  return (
    <Tooltip title={hint} describeChild>
      <Chip
        size="small"
        color="warning"
        variant="outlined"
        data-drift={drift}
        sx={{ fontSize: "0.7rem" }}
        label={
          <>
            <span>{t("drift", { drift })}</span>
            <Box component="span" sx={VISUALLY_HIDDEN}>
              {`. ${hint}`}
            </Box>
          </>
        }
      />
    </Tooltip>
  );
}

/** How often Docker restarted the container, shown only when it has. */
export function ServiceRestartCount({ count }: { count: number | null }) {
  const t = useTranslations("adminServices.runtime");
  if (count === null || count <= 0) return null;
  return (
    <Typography
      component="span"
      variant="caption"
      sx={{ display: "block", color: "var(--mui-palette-Alert-warningColor)", fontWeight: 500 }}
    >
      {t("restartCount", { count })}
    </Typography>
  );
}

function isMissingReading(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof ApiClientError && cause.status === 404;
}

/**
 * The container's start time, restarts and resource use. Statistics are read
 * when the card opens and on Refresh; each reading says how old it is.
 */
export function ServiceRuntimeCard({ service }: { service: AdminServiceDetail }) {
  const t = useTranslations("adminServices.runtime");
  const format = useAdminFormat();
  const locale = useLocale();
  useNow(AGE_TICK_MS);
  const measurable = !WITHOUT_CONTAINER.has(service.status);
  const stats = useServiceStats(service.manifest.id, measurable);
  const cpu = useMemo(
    () => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }),
    [locale],
  );

  const reading = stats.data;
  let statistics: React.ReactNode;
  if (!measurable) statistics = <Typography variant="body2">{t("notRunning")}</Typography>;
  else if (stats.isError)
    statistics = (
      <Typography variant="body2">
        {isMissingReading(stats.error) ? t("noReading") : t("unavailable")}
      </Typography>
    );
  else if (!reading) statistics = <Typography variant="body2">{t("loading")}</Typography>;
  else {
    const limit = reading.memoryLimitBytes;
    const share = limit === null ? null : reading.memoryBytes / limit;
    statistics = (
      <Stack sx={{ gap: 1 }}>
        <MetaRow
          label={t("cpu")}
          value={
            <Stack sx={{ gap: 0.25 }}>
              <Typography variant="body2">{cpu.format(reading.cpuPercent / 100)}</Typography>
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {t("cpuHint")}
              </Typography>
            </Stack>
          }
        />
        <MetaRow
          label={t("memory")}
          value={
            <Stack sx={{ gap: 0.5, maxWidth: 360 }}>
              <Typography variant="body2">
                {limit === null || share === null
                  ? t("memoryNoLimit", { used: format.bytes(reading.memoryBytes) })
                  : t("memoryOfLimit", {
                      used: format.bytes(reading.memoryBytes),
                      limit: format.bytes(limit),
                      share: format.percent(share),
                    })}
              </Typography>
              {share !== null && (
                <LinearProgress
                  variant="determinate"
                  value={Math.min(100, share * 100)}
                  color={share >= 0.9 ? "warning" : "primary"}
                  aria-label={t("memoryUsage")}
                />
              )}
            </Stack>
          }
        />
      </Stack>
    );
  }

  return (
    <Card variant="outlined">
      <CardContent>
        <Stack sx={{ gap: 1.5 }}>
          <Stack
            direction="row"
            sx={{ gap: 1, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}
          >
            <Typography variant="subtitle2" sx={{ color: "text.secondary" }}>
              {t("title")}
            </Typography>
            <Button
              size="small"
              startIcon={<RefreshIcon fontSize="small" />}
              disabled={!measurable || stats.isFetching}
              onClick={() => void stats.refetch()}
            >
              {t("refreshStatistics")}
            </Button>
          </Stack>
          {service.status === "unverified" && (
            <CompactAlert severity="warning">
              {t("unverified", {
                serviceId: service.manifest.id,
                coordinator: coordinatorArg(service.manifest.id),
              })}
            </CompactAlert>
          )}
          <MetaRow
            label={t("started")}
            value={
              service.startedAt
                ? t("startedValue", {
                    time: format.timestamp(service.startedAt),
                    age: format.relative(service.startedAt),
                  })
                : t("unrecorded")
            }
          />
          <MetaRow
            label={t("restarts")}
            value={
              service.restartCount === null
                ? t("unrecorded")
                : t("restartsValue", { count: service.restartCount })
            }
          />
          <Box role="status" aria-live="polite">
            {statistics}
          </Box>
          {/* Outside the live region: its age re-words every tick and is not news. */}
          {measurable && !stats.isError && reading && (
            <Typography variant="caption" sx={{ color: "text.secondary", mt: -0.5 }}>
              {t("measured", { age: format.relative(reading.at) })}
            </Typography>
          )}
        </Stack>
      </CardContent>
    </Card>
  );
}
