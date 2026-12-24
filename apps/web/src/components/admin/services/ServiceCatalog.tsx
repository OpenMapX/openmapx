"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";

import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";

import Typography from "@mui/material/Typography";
import type { AdminServiceSummary } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { useServicesList } from "@/hooks/useServices";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useNow } from "@/lib/useNow";
import {
  AdminCatalogIdentity,
  AdminCatalogRow,
  AdminCatalogTable,
} from "../shared/AdminCatalogTable";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useCatalogFilters } from "../shared/CatalogFilterState";
import { CatalogFilters } from "../shared/CatalogFilters";
import { CompactAlert } from "../shared/CompactAlert";
import { useServiceStatusLabel } from "../shared/ServiceStatusChip";
import { TableEmptyState } from "../shared/TableEmptyState";
import { useClientPagination } from "../shared/tableHooks";
import { ServiceHealthLabel } from "./ServiceHealthLabel";
import { ServiceDriftChip, ServiceRestartCount } from "./ServiceRuntime";

/** How often the list's "Updated …" age is worded again. */
const AGE_TICK_MS = 15_000;

type QualityFilter = "all" | AdminServiceSummary["quality"];

const emptyServices: AdminServiceSummary[] = [];

function ProvidesCell({ provides }: { provides: string[] }) {
  return (
    <Typography variant="caption" sx={{ color: "text.secondary" }}>
      {provides.join(", ") || "—"}
    </Typography>
  );
}

const SKELETON_KEYS = ["a", "b", "c", "d", "e", "f"] as const;

function SkeletonRows() {
  return SKELETON_KEYS.map((key) => (
    <AdminCatalogRow
      key={key}
      name={<Skeleton width="75%" height={36} />}
      status={<Skeleton width="70%" height={24} />}
      runtime={<Skeleton width="85%" height={24} />}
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
  unhealthy: boolean,
): AdminServiceSummary[] {
  const q = search.trim().toLowerCase();
  return services.filter((s) => {
    if (unhealthy && s.health !== "unhealthy") return false;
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
  const { data, dataUpdatedAt, isLoading, isError, refetch } = useServicesList({ poll: true });

  const { filters, updateFilters, resetFilters } = useCatalogFilters();
  const { search, origin: quality, enabled: enabledFilter, capability, unhealthy } = filters;
  const statusLabel = useServiceStatusLabel();

  const services = data?.services ?? emptyServices;
  const summary = data?.summary;
  const unhealthyCount = services.filter((s) => s.health === "unhealthy").length;
  const filtered = useMemo(
    () => filterServices(services, search, quality, enabledFilter, capability, unhealthy),
    [services, search, quality, enabledFilter, capability, unhealthy],
  );
  const { paged, paginationProps, setPage } = useClientPagination(filtered);
  const changeFilters = (changes: Partial<typeof filters>) => {
    updateFilters(changes);
    setPage(0);
  };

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
            {(unhealthyCount > 0 || unhealthy) && (
              <Button
                color="error"
                aria-pressed={unhealthy}
                variant={unhealthy ? "outlined" : "text"}
                onClick={() => changeFilters({ unhealthy: !unhealthy })}
              >
                {t("onlyUnhealthy", { count: unhealthyCount })}
              </Button>
            )}
            <Button size="small" component={Link} href="/admin/system/deployment">
              {t("deployment")}
            </Button>
          </>
        }
      />
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t("hostSnapshot")}
      </Typography>
      {data?.acquisition.state === "unavailable" && (
        <CompactAlert severity="warning">
          {t("operationsAgentIsUnavailableService")}
          <Button onClick={() => void refetch()} size="small">
            {tCommon("retry")}
          </Button>
        </CompactAlert>
      )}
      <Box
        component="details"
        sx={{ typography: "body2", "& summary": { cursor: "pointer", color: "primary.main" } }}
      >
        <summary>{t("hostInstructions")}</summary>
        <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
          {t.rich("lifecycleOnHostList", {
            code: (chunks) => (
              <Box component="code" sx={{ fontFamily: "monospace", typography: "body2" }}>
                {chunks}
              </Box>
            ),
          })}
        </Typography>
      </Box>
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
            applied={[
              enabledFilter === "all" ? "" : t(enabledFilter),
              capability,
              quality === "all" ? "" : t(quality === "built-in" ? "builtIn" : "community"),
            ]}
            filtered={
              unhealthy || !!search || quality !== "all" || enabledFilter !== "all" || !!capability
            }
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
        pagination={data && <AdminTablePagination {...paginationProps} />}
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
            {data ? tCommon("refreshFailed") : t("failedToLoadServicesThe")}
          </CompactAlert>
        )}
        <AdminCatalogTable
          label={t("services")}
          columns={{
            name: t("service"),
            status: t("healthColumn"),
            runtime: t("runtime.title"),
            details: t("provides"),
            meta: t("origin"),
            trailing: t("enabledState"),
          }}
        >
          {!data && isError ? null : !data ? (
            <SkeletonRows />
          ) : filtered.length === 0 ? (
            <TableEmptyState
              colSpan={6}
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
                  svc.health === "healthy" ||
                  svc.health === "unhealthy" ||
                  svc.health === "starting" ? (
                    <ServiceHealthLabel health={svc.health} />
                  ) : (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {t("noHealthResult")}
                    </Typography>
                  )
                }
                runtime={
                  <Stack direction="row" sx={{ gap: 0.75, flexWrap: "wrap", alignItems: "center" }}>
                    <Typography
                      component="span"
                      variant="caption"
                      sx={{
                        color:
                          svc.status === "restarting" || svc.status === "unverified"
                            ? "var(--mui-palette-Alert-warningColor)"
                            : svc.status === "exited"
                              ? "var(--mui-palette-Alert-errorColor)"
                              : "text.secondary",
                        fontWeight: svc.status === "running" ? 400 : 600,
                      }}
                    >
                      {statusLabel(svc.status)}
                    </Typography>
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
