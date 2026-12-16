"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { AdminServiceSummary } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { useServiceHealthCheck, useServicesList } from "@/hooks/useServices";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useNow } from "@/lib/useNow";
import { useActivityClient } from "../activity/activityQueries";
import {
  AdminCatalogIdentity,
  AdminCatalogRow,
  AdminCatalogTable,
} from "../shared/AdminCatalogTable";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useAdminToast } from "../shared/AdminToast";
import { useCatalogFilters } from "../shared/CatalogFilterState";
import { CatalogFilters } from "../shared/CatalogFilters";
import { CompactAlert } from "../shared/CompactAlert";
import { ServiceStatusChip } from "../shared/ServiceStatusChip";
import { TableEmptyState } from "../shared/TableEmptyState";
import { useClientPagination } from "../shared/tableHooks";
import { ServiceHealthLabel } from "./ServiceHealthLabel";
import { ServiceDriftChip, ServiceRestartCount } from "./ServiceRuntime";

/** How often the list's "Updated …" age is worded again. */
const AGE_TICK_MS = 15_000;

type QualityFilter = "all" | AdminServiceSummary["quality"];

const emptyServices: AdminServiceSummary[] = [];

function ProvidesCell({ provides }: { provides: string[] }) {
  const t = useTranslations("adminServices");
  if (!provides.length) {
    return (
      <Typography
        variant="body2"
        sx={{
          color: "text.disabled",
        }}
      >
        —
      </Typography>
    );
  }
  return (
    <Stack
      direction="row"
      sx={{
        gap: 0.5,
        flexWrap: "wrap",
      }}
    >
      {provides.slice(0, 3).map((p) => (
        <Chip key={p} label={p} size="small" variant="outlined" sx={{ fontSize: "0.75rem" }} />
      ))}
      {provides.length > 3 && (
        <Tooltip title={provides.slice(3).join(", ")}>
          <Chip
            label={t("moreCount", { count: provides.length - 3 })}
            size="small"
            variant="outlined"
            sx={{ fontSize: "0.75rem" }}
          />
        </Tooltip>
      )}
    </Stack>
  );
}

const SKELETON_KEYS = ["a", "b", "c", "d", "e", "f"] as const;

function SkeletonRows() {
  return SKELETON_KEYS.map((key) => (
    <AdminCatalogRow
      key={key}
      name={<Skeleton width="75%" height={36} />}
      status={<Skeleton width="70%" height={24} />}
      details={<Skeleton width="80%" height={24} />}
      meta={<Skeleton width={60} height={18} />}
      trailing={<Skeleton width={60} height={18} />}
    />
  ));
}

function filterServices(
  services: AdminServiceSummary[],
  search: string,
  quality: QualityFilter,
  enabled: "all" | "enabled" | "disabled",
  capability: string,
): AdminServiceSummary[] {
  const q = search.trim().toLowerCase();
  return services.filter((s) => {
    if (quality !== "all" && s.isBuiltIn !== (quality === "built-in")) return false;
    if (enabled !== "all" && s.enabled !== (enabled === "enabled")) return false;
    if (capability && !s.provides.includes(capability)) return false;
    if (!q) return true;
    return (
      s.id.toLowerCase().includes(q) ||
      s.name.toLowerCase().includes(q) ||
      (s.description?.toLowerCase().includes(q) ?? false) ||
      s.provides.some((p) => p.toLowerCase().includes(q))
    );
  });
}

function ListFreshness({ updatedAt }: { updatedAt: number }) {
  const tRuntime = useTranslations("adminServices.runtime");
  const format = useAdminFormat();
  useNow(AGE_TICK_MS);
  return (
    <Typography variant="caption" sx={{ color: "text.secondary" }}>
      {tRuntime("listFreshness", { age: format.relative(updatedAt) })}
    </Typography>
  );
}

export function ServiceCatalog() {
  const { apiUrl } = useActivityClient();
  return <ServiceCatalogView key={apiUrl} />;
}

function ServiceCatalogView() {
  const t = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const { client } = useActivityClient();
  const owner = useAdminMutationOwner(client);
  const showToast = useAdminToast();
  const { data, dataUpdatedAt, isLoading, isError, refetch } = useServicesList({ poll: true });

  const { filters, updateFilters, resetFilters } = useCatalogFilters();
  const { search, origin: quality, enabled: enabledFilter, capability } = filters;

  const services = data?.services ?? emptyServices;
  const summary = data?.summary;
  const filtered = useMemo(
    () => filterServices(services, search, quality, enabledFilter, capability),
    [services, search, quality, enabledFilter, capability],
  );
  const { paged, paginationProps, setPage } = useClientPagination(filtered);
  const changeFilters = (changes: Partial<typeof filters>) => {
    updateFilters(changes);
    setPage(0);
  };

  const healthCheckMutation = useServiceHealthCheck();

  async function checkHealth() {
    const execution = owner;
    try {
      const result = await healthCheckMutation.mutateAsync();
      if (execution.active) showToast(t("checkedServices", { count: result.statuses.length }));
    } catch (error) {
      if (execution.active) showToast(adminErrorText(error, t("checkFailed")), "error");
    }
  }

  return (
    <Stack
      sx={{
        gap: 2,
      }}
    >
      <AdminPageHeader
        title={t("services")}
        subtitle={t("serviceCounts", {
          total: summary?.total ?? "—",
          running: summary?.running ?? "—",
          stopped: summary?.stopped ?? "—",
        })}
        actions={
          <>
            <Button
              size="small"
              variant="outlined"
              onClick={() => void checkHealth()}
              disabled={healthCheckMutation.isPending}
            >
              {healthCheckMutation.isPending ? t("checking") : t("runServiceCheck")}
            </Button>
            <Button size="small" component={Link} href="/admin/system/deployment">
              {t("deployment")}
            </Button>
          </>
        }
      />
      {data?.acquisition.state === "unavailable" && (
        <CompactAlert severity="warning">
          {t("operationsAgentIsUnavailableService")}
          <Button onClick={() => void refetch()} size="small">
            {tCommon("retry")}
          </Button>
        </CompactAlert>
      )}
      <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
        {t.rich("lifecycleOnHostList", {
          code: (chunks) => (
            <Box component="code" sx={{ fontFamily: "monospace", fontSize: "0.8rem" }}>
              {chunks}
            </Box>
          ),
        })}
      </Typography>
      {!!data?.capabilityInventory?.unrecognized.length && (
        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <details>
            <summary>
              {t("unrecognizedVocabulary", {
                count: data.capabilityInventory.unrecognized.length,
              })}
            </summary>
            <Typography variant="body2">{t("customVendorNamesAreAllowed")}</Typography>
            {data.capabilityInventory.unrecognized.map((item) => (
              <Typography variant="body2" key={item.capability}>
                {item.capability}: {item.serviceIds.join(", ")}
              </Typography>
            ))}
          </details>
        </Paper>
      )}
      <AdminTableSurface
        toolbar={
          <CatalogFilters
            label={t("searchServices")}
            placeholder={t("searchByNameIdOr")}
            value={search}
            onChange={(search) => changeFilters({ search })}
            filtered={!!search || quality !== "all" || enabledFilter !== "all" || !!capability}
            onClear={() => {
              resetFilters();
              setPage(0);
            }}
          >
            <TextField
              select
              size="small"
              label={t("enabledState")}
              value={enabledFilter}
              onChange={(e) => changeFilters({ enabled: e.target.value as typeof enabledFilter })}
            >
              <MenuItem value="all">{t("allServices")}</MenuItem>
              <MenuItem value="enabled">{t("enabled")}</MenuItem>
              <MenuItem value="disabled">{t("disabled")}</MenuItem>
            </TextField>
            <TextField
              select
              size="small"
              label={t("exactCapability")}
              slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
              value={capability}
              onChange={(e) => changeFilters({ capability: e.target.value })}
            >
              <MenuItem value="">{t("allCapabilities")}</MenuItem>
              {[
                ...new Set([
                  ...(data?.capabilityInventory?.recognized ?? []),
                  ...(data?.capabilityInventory?.unrecognized ?? []).map((item) => item.capability),
                ]),
              ]
                .sort()
                .map((item) => (
                  <MenuItem key={item} value={item}>
                    {item}
                  </MenuItem>
                ))}
            </TextField>
            <TextField
              select
              label={t("origin")}
              value={quality}
              onChange={(event) => changeFilters({ origin: event.target.value as QualityFilter })}
            >
              <MenuItem value="all">{t("allOrigins")}</MenuItem>
              <MenuItem value="built-in">{t("builtIn")}</MenuItem>
              <MenuItem value="community">{t("community")}</MenuItem>
            </TextField>
          </CatalogFilters>
        }
        pagination={<AdminTablePagination {...paginationProps} />}
      >
        {summary && summary.unknown > 0 && (
          <CompactAlert severity="warning">
            {t("unknownServices", { count: summary.unknown })}
          </CompactAlert>
        )}
        {isError && (
          <CompactAlert
            severity="error"
            variant="outlined"
            action={
              <Button color="inherit" size="small" onClick={() => refetch()}>
                {tCommon("retry")}
              </Button>
            }
          >
            {t("failedToLoadServicesThe")}
          </CompactAlert>
        )}
        <AdminCatalogTable
          label={t("services")}
          columns={{
            name: t("service"),
            status: t("status"),
            details: t("provides"),
            meta: t("origin"),
            trailing: t("enabledState"),
          }}
        >
          {isLoading ? (
            <SkeletonRows />
          ) : filtered.length === 0 ? (
            <TableEmptyState
              colSpan={5}
              message={
                services.length === 0
                  ? t("noServicesRegisteredYet")
                  : t("noServicesMatchTheCurrent")
              }
            />
          ) : (
            paged.map((svc) => (
              <AdminCatalogRow
                key={svc.id}
                name={
                  <AdminCatalogIdentity id={svc.id} version={svc.version}>
                    <Link href={`/admin/system/services/${encodeURIComponent(svc.id)}`}>
                      {svc.name}
                    </Link>
                  </AdminCatalogIdentity>
                }
                status={
                  <Stack direction="row" sx={{ gap: 0.75, flexWrap: "wrap", alignItems: "center" }}>
                    <ServiceStatusChip status={svc.status} />
                    <ServiceHealthLabel health={svc.health} />
                    <ServiceDriftChip drift={svc.drift} serviceId={svc.id} />
                    <ServiceRestartCount count={svc.restartCount} />
                  </Stack>
                }
                details={<ProvidesCell provides={svc.provides} />}
                trailing={
                  <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {svc.enabled ? t("enabled") : t("disabled")}
                  </Typography>
                }
                meta={
                  <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {svc.isBuiltIn ? t("builtIn") : t("community")}
                  </Typography>
                }
              />
            ))
          )}
        </AdminCatalogTable>
      </AdminTableSurface>
      {!isLoading && !isError && filtered.length > 0 && (
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
          }}
        >
          {t("showingServices", {
            shown: filtered.length,
            total: services.length,
          })}
        </Typography>
      )}
      {data && dataUpdatedAt > 0 && <ListFreshness updatedAt={dataUpdatedAt} />}
    </Stack>
  );
}
