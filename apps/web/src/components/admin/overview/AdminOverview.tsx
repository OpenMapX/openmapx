"use client";

import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import RefreshIcon from "@mui/icons-material/Refresh";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { useIntegrationAdmin, useIntegrationReload } from "@/lib/admin/integrationAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { AttentionList } from "../attention/AttentionList";
import { useAttentionPollingSafe } from "../attention/useAttention";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useAdminToast } from "../shared/AdminToast";
import { ErrorState } from "../shared/ErrorState";
import { InstanceSummary, OverviewHeader } from "./InstanceSummary";
import { IntegrationCredentials } from "./IntegrationCredentials";
import { RecentActivity } from "./RecentActivity";

export function AdminOverview() {
  const t = useTranslations("adminOverview");
  const admin = useIntegrationAdmin();
  const owner = useAdminMutationOwner(admin.client);
  const showToast = useAdminToast();

  const qc = useQueryClient();
  const safe = useAttentionPollingSafe();
  const overview = useQuery({
    ...admin.queries.overview(),
    refetchInterval: safe ? 60_000 : false,
    refetchIntervalInBackground: false,
  });
  const { data, dataUpdatedAt } = overview;
  useEffect(() => {
    if (data)
      qc.setQueryData(["admin", "attention", admin.apiUrl], data.attention, {
        updatedAt: dataUpdatedAt,
      });
  }, [qc, admin.apiUrl, data, dataUpdatedAt]);
  const credentialsOverview = useQuery({
    ...admin.queries.credentials(),
    refetchInterval: safe ? 60_000 : false,
    refetchIntervalInBackground: false,
  });

  const healthSweep = useMutation({
    mutationKey: ["integration-health-sweep", admin.apiUrl],
    retry: false,
    mutationFn: async () => {
      try {
        await admin.healthSweep();
        void admin.refresh();
        if (owner.active) showToast(t("healthChecksComplete"));
      } catch (err) {
        if (owner.active) showToast(t("healthCheckSweepFailed"), "error");
        throw err;
      }
    },
  });

  const reloadMutation = useIntegrationReload();

  const isBusy = healthSweep.isPending || reloadMutation.isPending;
  const error = overview.isError && (
    <ErrorState
      message={t(data ? "lastKnownOverview" : "failedToLoadOverviewData")}
      onRetry={() => void overview.refetch()}
    />
  );

  if (!data) {
    return (
      <Stack sx={{ gap: 2 }}>
        <AdminPageHeader title={t("overview")} />
        {error || (
          <>
            <Skeleton variant="rounded" height={184} />
            <Skeleton variant="rounded" height={64} />
          </>
        )}
      </Stack>
    );
  }

  return (
    <Stack sx={{ gap: 2 }}>
      {overview.isError ? (
        <AdminPageHeader title={t("overview")} />
      ) : (
        <OverviewHeader systemHealth={data.systemHealth} />
      )}
      {error}
      {(!overview.isError || data.attention.length > 0) && (
        <AdminTableSurface title={t("needsAttention")}>
          <Box sx={{ px: 1.5 }}>
            <AttentionList items={data.attention} />
          </Box>
        </AdminTableSurface>
      )}
      <InstanceSummary
        users={data.users}
        services={data.services}
        integrations={data.integrations}
      />
      <AdminTableSurface
        title={t("credentialsOverview")}
        toolbar={
          <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
            <Button
              variant="outlined"
              startIcon={<PlayArrowIcon />}
              onClick={() => healthSweep.mutate()}
              disabled={isBusy}
            >
              {healthSweep.isPending ? t("running") : t("healthChecks")}
            </Button>
            <Button
              variant="outlined"
              startIcon={<RefreshIcon />}
              onClick={() =>
                reloadMutation.mutate(undefined, {
                  onSuccess: () => {
                    if (owner.active) showToast(t("reloadJobQueued"), "info");
                  },
                  onError: () => {
                    if (owner.active) showToast(t("reloadFailed"), "error");
                  },
                })
              }
              disabled={isBusy}
            >
              {reloadMutation.isPending ? t("reloading") : t("reload")}
            </Button>
          </Stack>
        }
      >
        {credentialsOverview.isError ? (
          <ErrorState
            message={t("failedToLoadCredentialsSummary")}
            onRetry={() => void credentialsOverview.refetch()}
          />
        ) : credentialsOverview.isPending ? (
          <Typography role="status" variant="body2" sx={{ p: 1.5, color: "text.secondary" }}>
            {t("credentialsLoading")}
          </Typography>
        ) : (
          <IntegrationCredentials {...credentialsOverview.data} />
        )}
      </AdminTableSurface>
      <RecentActivity recentActivity={data.recentActivity} activeJobs={data.activeJobs} />
    </Stack>
  );
}
