"use client";

import RefreshIcon from "@mui/icons-material/Refresh";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import Tooltip from "@mui/material/Tooltip";
import type { ConditionsAdministration } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { adminTabsForPath } from "@/lib/admin/adminNavigation";
import { useConditionsAdmin, useConditionsError } from "@/lib/admin/conditionsAdmin";
import { useAdminTab } from "@/lib/admin/useAdminQueryState";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { ErrorState } from "../shared/ErrorState";
import { AccountsTab } from "./AccountsTab";
import { ConditionsActionsProvider } from "./ConditionsActions";
import { ConditionsUnavailable } from "./ConditionsUnavailable";
import { DecisionsTab } from "./DecisionsTab";
import { FeedsTab } from "./FeedsTab";
import { needsAttention } from "./feedStanding";
import { ImportersTab } from "./ImportersTab";
import { LimitsTab } from "./LimitsTab";
import { StatusTab } from "./StatusTab";

const TABS = adminTabsForPath("/admin/data/conditions");

function Workspace({ administration }: { administration: ConditionsAdministration }) {
  const t = useTranslations("adminConditions");
  const errorText = useConditionsError();
  const { queries } = useConditionsAdmin();
  const [tab, setTab] = useAdminTab(TABS);
  const query = useQuery(queries.status());
  const status = query.data;
  const name = TABS[tab] ?? "status";
  const waiting = status?.feeds.filter(needsAttention).length ?? 0;
  const needsStatus = ["status", "importers", "limits"].includes(name);
  return (
    <>
      <Tabs
        value={tab}
        onChange={(_event, value: number) => setTab(value)}
        variant="scrollable"
        scrollButtons="auto"
        allowScrollButtonsMobile
        aria-label={t("sections")}
        sx={{ borderBottom: 1, borderColor: "divider" }}
      >
        {TABS.map((id) => (
          <Tab
            key={id}
            id={`conditions-tab-${id}`}
            aria-controls={`conditions-panel-${id}`}
            label={t(`tab.${id}`)}
            icon={
              id === "status" && waiting > 0 ? (
                <Chip
                  size="small"
                  color="warning"
                  label={waiting}
                  aria-label={t("waitingCount", { count: waiting })}
                />
              ) : undefined
            }
            iconPosition="end"
          />
        ))}
      </Tabs>
      <Box
        role="tabpanel"
        id={`conditions-panel-${name}`}
        aria-labelledby={`conditions-tab-${name}`}
        sx={{ pt: 2 }}
      >
        {query.isError && (
          <Box sx={{ mb: 2 }}>
            <ErrorState message={errorText(query.error)} onRetry={() => void query.refetch()} />
          </Box>
        )}
        {needsStatus && query.isPending && <Skeleton variant="rounded" height={260} />}
        {status && name === "status" && (
          <StatusTab status={status} administration={administration} />
        )}
        {name === "feeds" && <FeedsTab administration={administration} />}
        {status && name === "importers" && <ImportersTab status={status} />}
        {name === "accounts" && <AccountsTab />}
        {status && name === "limits" && <LimitsTab instance={status.instance} />}
        {name === "decisions" && <DecisionsTab />}
      </Box>
    </>
  );
}

/** Administers the OpenConditions service installed on this server, or says why it cannot. */
export function ConditionsPage() {
  const t = useTranslations("adminConditions");
  const errorText = useConditionsError();
  const { queries, refresh } = useConditionsAdmin();
  const administration = useQuery(queries.administration());
  const ready = administration.data?.state === "ready";
  return (
    <Stack sx={{ gap: 2 }}>
      <AdminPageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          ready && (
            <Tooltip title={t("refresh")}>
              <IconButton size="small" onClick={() => void refresh()} aria-label={t("refresh")}>
                <RefreshIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )
        }
      />
      {administration.isPending && <Skeleton variant="rounded" height={320} />}
      {administration.isError && (
        <ErrorState
          message={errorText(administration.error)}
          onRetry={() => void administration.refetch()}
        />
      )}
      {administration.data &&
        (ready ? (
          <ConditionsActionsProvider>
            <Workspace administration={administration.data} />
          </ConditionsActionsProvider>
        ) : (
          <ConditionsUnavailable administration={administration.data} />
        ))}
    </Stack>
  );
}
