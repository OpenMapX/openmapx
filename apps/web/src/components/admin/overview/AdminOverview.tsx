"use client";

import Box from "@mui/material/Box";

import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useIntegrationAdmin } from "@/lib/admin/integrationAdmin";

import { AttentionList } from "../attention/AttentionList";
import { useAttentionPollingSafe } from "../attention/useAttention";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTableSurface } from "../shared/AdminTableSurface";

import { ErrorState } from "../shared/ErrorState";
import { InstanceSummary, OverviewHeader } from "./InstanceSummary";
import { IntegrationCredentials } from "./IntegrationCredentials";
import { RecentActivity } from "./RecentActivity";
import { useSyncAttentionCache } from "./useSyncAttentionCache";

export function AdminOverview() {
  const t = useTranslations("adminOverview");
  const admin = useIntegrationAdmin();

  const safe = useAttentionPollingSafe();
  const overview = useQuery({
    ...admin.queries.overview(),
    refetchInterval: safe ? 60_000 : false,
    refetchIntervalInBackground: false,
  });
  const { data, dataUpdatedAt } = overview;
  useSyncAttentionCache(admin.apiUrl, data?.attention, dataUpdatedAt);
  const credentialsOverview = useQuery({
    ...admin.queries.credentials(),
    refetchInterval: safe ? 60_000 : false,
    refetchIntervalInBackground: false,
  });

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
          <Box
            id="overview-attention"
            tabIndex={-1}
            aria-label={t("needsAttention")}
            role="region"
            sx={{ px: 1.5, scrollMarginTop: 16 }}
          >
            <AttentionList items={data.attention} />
          </Box>
        </AdminTableSurface>
      )}
      <InstanceSummary
        users={data.users}
        services={data.services}
        integrations={data.integrations}
      />
      <AdminTableSurface title={t("credentialsOverview")}>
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
