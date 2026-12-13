"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useId } from "react";
import { useIntegrationAdmin } from "@/lib/admin/integrationAdmin";
import { HostCommand } from "../shared/HostCommand";

const LEAVE_SAFE_MODE = "openmapx control safe-mode off";

/** Show what triggered safe mode and how the host operator can recover. */
export function SafeModeNotice() {
  const t = useTranslations("adminIntegrations");
  const admin = useIntegrationAdmin();
  const titleId = useId();
  const { data: state } = useQuery(admin.queries.safeMode());
  const { data: integrations } = useQuery({
    ...admin.queries.list(),
    enabled: state?.reason === "automatic" && state.integrationId !== null,
  });

  if (!state?.active) return null;

  const blamed = state.integrationId;
  const name =
    blamed === null
      ? null
      : (integrations?.find((integration) => integration.id === blamed)?.name ?? blamed);
  // Automatic safe mode does not always know which integration was loading.
  const reason =
    state.reason === "env"
      ? t("safeModeReasonEnv")
      : state.reason === "automatic"
        ? name === null
          ? t("safeModeReasonAutomaticUnnamed")
          : t("safeModeReasonAutomatic", { name })
        : t("safeModeReasonOperator");
  const next =
    state.reason === "env"
      ? t("safeModeEnvFix")
      : state.reason === "automatic"
        ? name === null
          ? t("safeModeAutomaticFixUnnamed")
          : t("safeModeAutomaticFix", { name })
        : null;

  return (
    <Alert
      role="region"
      aria-labelledby={titleId}
      severity="warning"
      variant="outlined"
      sx={{ "& .MuiAlert-message": { minWidth: 0, overflowWrap: "anywhere" } }}
    >
      <AlertTitle id={titleId}>{t("safeModeTitle")}</AlertTitle>
      <Stack sx={{ gap: 0.75, alignItems: "flex-start" }}>
        <Typography variant="body2">{reason}</Typography>
        {next && <Typography variant="body2">{next}</Typography>}
        {state.reason !== "env" && (
          <>
            <Typography variant="body2">{t("safeModeHostRecovery")}</Typography>
            <HostCommand command={LEAVE_SAFE_MODE} />
          </>
        )}
      </Stack>
    </Alert>
  );
}
