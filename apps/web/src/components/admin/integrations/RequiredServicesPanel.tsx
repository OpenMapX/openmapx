"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { AdminServiceSummary } from "@openmapx/core/api-contracts";
import { isPlatformOrderedCapability } from "@openmapx/core/utils/platform-endpoints";
import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRef } from "react";
import { QueryState } from "@/components/ui/QueryState";
import { useServicesList } from "@/hooks/useServices";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { useIntegrationAdmin } from "@/lib/admin/integrationAdmin";
import { bindingOrCredentialRefused } from "@/lib/admin/integrationErrors";
import { statusColor, useServiceStatusLabel } from "../shared/ServiceStatusChip";
import { CapabilityBindingPicker } from "./CapabilityBindingPicker";

type RequireEntry =
  import("@openmapx/core/api-contracts").AdminIntegrationSummary["requires"][number];

function ServiceRequireRow({
  req,
  services,
}: {
  req: RequireEntry & { service: string };
  services: AdminServiceSummary[];
}) {
  const t = useTranslations("adminIntegrations");
  const statusLabel = useServiceStatusLabel();
  const installed = services.find((s) => s.id === req.service);

  return (
    <Stack
      direction={{ xs: "column", md: "row" }}
      spacing={2}
      sx={{
        alignItems: "center",
      }}
    >
      <Typography
        variant="body2"
        sx={{
          fontFamily: "monospace",
          minWidth: 180,
        }}
      >
        {req.service}
        {req.optional && (
          <Typography
            component="span"
            variant="caption"
            sx={{
              color: "text.secondary",
            }}
          >
            {" "}
            {t("optional")}
          </Typography>
        )}
      </Typography>
      {installed ? (
        <Chip
          variant="outlined"
          color={statusColor(installed.status)}
          label={t("installedStatus", { statusLabel: statusLabel(installed.status) })}
        />
      ) : req.optional ? (
        <Alert severity="info" sx={{ flex: 1 }}>
          {t("notInstalledUsingPublicFallback")}
        </Alert>
      ) : (
        <Alert severity="warning" sx={{ flex: 1 }}>
          {t("requiredButNotInstalled")}
        </Alert>
      )}
    </Stack>
  );
}

function CapabilityRequireRow({
  req,
  services,
  currentBinding,
  onBind,
  disabled,
  activeServiceId,
}: {
  req: RequireEntry & { capability: string };
  services: AdminServiceSummary[];
  currentBinding: string | null;
  onBind: (serviceId: string | null) => void;
  disabled: boolean;
  activeServiceId: string | null;
}) {
  const t = useTranslations("adminIntegrations");
  const providers = services.filter((s) => s.provides.includes(req.capability));

  return (
    <Stack
      direction={{ xs: "column", md: "row" }}
      spacing={2}
      sx={{
        alignItems: { xs: "stretch", md: "center" },
      }}
    >
      <Typography
        variant="body2"
        sx={{
          fontFamily: "monospace",
          minWidth: 180,
        }}
      >
        {t("anyCapability", { capability: req.capability })}
        {req.optional && (
          <Typography
            component="span"
            variant="caption"
            sx={{
              color: "text.secondary",
            }}
          >
            {" "}
            {t("optional")}
          </Typography>
        )}
      </Typography>
      {isPlatformOrderedCapability(req.capability) ? (
        <Alert severity="info" sx={{ flex: 1 }}>
          <Stack sx={{ alignItems: "flex-start" }}>
            <span>{t("platformOrderedCapability")}</span>
            <Button
              component={Link}
              href="/admin/settings/map?field=osmQuery.primaryEngine"
              size="small"
            >
              {t("openOsmQuerySettings")}
            </Button>
          </Stack>
        </Alert>
      ) : (
        <>
          <CapabilityBindingPicker
            capability={req.capability}
            providers={providers}
            value={currentBinding}
            onChange={onBind}
            disabled={disabled}
          />
          <Stack>
            <Typography variant="caption">
              {t("savedBinding", { binding: currentBinding ?? t("bindingAutomatic") })}
            </Typography>
            <Typography variant="caption">
              {t("activeBinding", { binding: activeServiceId ?? t("bindingUnresolved") })}
            </Typography>
            <Button size="small" disabled={disabled} onClick={() => onBind(currentBinding)}>
              {t("applySavedBinding")}
            </Button>
          </Stack>
          {providers.length === 0 && (
            <Alert severity="info" sx={{ flex: 1 }}>
              {t("noInstalledServicesProvideThis")}
            </Alert>
          )}
        </>
      )}
    </Stack>
  );
}

export function RequiredServicesPanel({
  integrationId,
  requires,
}: {
  integrationId: string;
  requires: RequireEntry[];
}) {
  const t = useTranslations("adminIntegrations");
  const admin = useIntegrationAdmin();
  const query = useServicesList();
  const { data: bindingsData, error: bindingsError } = useQuery(
    admin.queries.bindings(integrationId),
  );
  const pendingIntent = useRef<{ signature: string; key: string } | null>(null);
  const setBinding = useMutation({
    mutationKey: ["integration-binding", admin.apiUrl, integrationId],
    retry: false,
    onError: (error, input) => {
      if (pendingIntent.current?.key === input.operationId && bindingOrCredentialRefused(error))
        pendingIntent.current = null;
    },
    mutationFn: async (input: {
      apiUrl: string;
      integrationId: string;
      capability: string;
      serviceId: string | null;
      expectedServiceId: string | null;
      expectedRevision: string;
      operationId: string;
    }) => {
      const value = await admin.setBinding(
        input.integrationId,
        input.capability,
        input.serviceId,
        input,
      );
      if (pendingIntent.current?.key === input.operationId) pendingIntent.current = null;
      void admin.refresh();
      return value;
    },
  });
  const owned =
    setBinding.variables?.integrationId === integrationId &&
    setBinding.variables?.apiUrl === admin.apiUrl;
  const observedReceipt =
    owned && setBinding.data ? setBinding.data : bindingsData?.lastApplication;
  const receipt =
    observedReceipt &&
    observedReceipt.desiredRevision === bindingsData?.desiredRevision &&
    (observedReceipt.runtime === "unknown" ||
      observedReceipt.runtimeGenerationId === (bindingsData?.runtime?.generationId ?? null))
      ? observedReceipt
      : null;
  const busy = owned && setBinding.isPending;
  function bind(capability: string, serviceId: string | null) {
    if (!bindingsData?.revision || busy) return;
    const expectedServiceId =
      bindingsData.bindings.find((b) => b.capability === capability)?.serviceId ?? null;
    const signature = JSON.stringify([
      admin.apiUrl,
      integrationId,
      capability,
      serviceId,
      expectedServiceId,
      bindingsData.revision,
    ]);
    if (pendingIntent.current?.signature !== signature)
      pendingIntent.current = { signature, key: crypto.randomUUID() };
    setBinding.mutate({
      apiUrl: admin.apiUrl,
      integrationId,
      capability,
      serviceId,
      expectedServiceId,
      expectedRevision: bindingsData.revision,
      operationId: pendingIntent.current.key,
    });
  }

  if (requires.length === 0) return null;

  const bindings = new Map((bindingsData?.bindings ?? []).map((b) => [b.capability, b.serviceId]));

  return (
    <Card variant="outlined">
      <CardContent>
        <Typography
          variant="subtitle2"
          gutterBottom
          sx={{
            color: "text.secondary",
          }}
        >
          {t("requiredServices")}
        </Typography>
        <Stack
          sx={{
            gap: 1.5,
          }}
        >
          {((owned && setBinding.error) || bindingsError) && (
            <Alert severity="error">
              {adminErrorText((owned && setBinding.error) || bindingsError, t("operationFailed"))}
            </Alert>
          )}
          {receipt && (
            <Alert
              severity={
                receipt.runtime === "applied"
                  ? "success"
                  : receipt.runtime === "failed"
                    ? "warning"
                    : "info"
              }
            >
              {receipt.runtime === "applied"
                ? t("bindingSavedAndActive")
                : receipt.reason === "integration_disabled"
                  ? t("bindingSavedIntegrationIsDisabled")
                  : receipt.runtime === "failed"
                    ? t("bindingSavedReloadFailedPrevious")
                    : t("bindingStatusRequiresReconciliationReview")}
            </Alert>
          )}
          {bindingsData && !bindingsData.runtime && (
            <Typography variant="caption">
              {t("runtimeUnavailableOrIntegrationDisabled")}
            </Typography>
          )}
          <Button size="small" onClick={() => void admin.refresh()}>
            {t("refreshBindingStatus")}
          </Button>
          <QueryState query={query}>
            {({ services }) =>
              requires.map((r, idx) => {
                const key = r.service ?? r.capability ?? `req-${idx}`;
                if (r.service) {
                  return (
                    <ServiceRequireRow
                      key={key}
                      req={r as RequireEntry & { service: string }}
                      services={services}
                    />
                  );
                }
                if (r.capability) {
                  const capability = r.capability;
                  return (
                    <CapabilityRequireRow
                      key={key}
                      req={r as RequireEntry & { capability: string }}
                      services={services}
                      currentBinding={bindings.get(capability) ?? null}
                      onBind={(serviceId) => bind(capability, serviceId)}
                      disabled={query.isError || busy || !bindingsData?.revision || !!bindingsError}
                      activeServiceId={bindingsData?.runtime?.bindings[capability] ?? null}
                    />
                  );
                }
                return null;
              })
            }
          </QueryState>
        </Stack>
      </CardContent>
    </Card>
  );
}
