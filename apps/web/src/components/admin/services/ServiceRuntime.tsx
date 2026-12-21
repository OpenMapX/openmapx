"use client";

import Box from "@mui/material/Box";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { AdminServiceDetail, AdminServiceDrift } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";

import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useNow } from "@/lib/useNow";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { CompactAlert } from "../shared/CompactAlert";
import { MetaRow } from "../shared/MetaRow";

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

// Legacy logs links target the instructions. Never request container logs from the browser.
function focusInstructions(node: HTMLElement | null) {
  node?.focus();
}
export function ServiceRuntimeCard({
  service,
  focusLogs,
}: {
  service: AdminServiceDetail;
  focusLogs?: boolean;
}) {
  const t = useTranslations("adminServices.runtime");
  const format = useAdminFormat();
  useNow(AGE_TICK_MS);
  const hostCommand = `openmapx services logs ${service.manifest.id}`;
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
          <Typography
            ref={focusLogs ? focusInstructions : undefined}
            tabIndex={-1}
            variant="body2"
            sx={{ overflowWrap: "anywhere" }}
          >
            {t("hostLogs")} <code>{hostCommand}</code>
          </Typography>
        </Stack>
      </CardContent>
    </Card>
  );
}
