"use client";

import HealthAndSafetyIcon from "@mui/icons-material/HealthAndSafety";
import MoreHorizIcon from "@mui/icons-material/MoreHoriz";
import RefreshIcon from "@mui/icons-material/Refresh";
import TuneIcon from "@mui/icons-material/Tune";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import Menu from "@/components/ui/Menu";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { useIntegrationAdmin, useIntegrationReload } from "@/lib/admin/integrationAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";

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
import { TableEmptyState } from "../shared/TableEmptyState";
import { useClientPagination } from "../shared/tableHooks";
import { DomainChip, useDomainLabel } from "./DomainChip";
import { IntegrationStatusDot, isSwitchedOn, isUnhealthyStatus } from "./IntegrationStatusDot";
import { LoadStateChip } from "./LoadStateChip";
import { SafeModeNotice } from "./SafeModeNotice";

export type IntegrationSummary = import("@openmapx/core/api-contracts").AdminIntegrationSummary;

type StatusFilter = "all" | "enabled" | "disabled" | "unhealthy" | "unconfigured";
type OriginFilter = "all" | "built-in" | "community";

function HealthCell({ integration }: { integration: IntegrationSummary }) {
  const t = useTranslations("adminIntegrations");
  const format = useAdminFormat();
  if (!integration.hasHealthCheck) {
    return (
      <Typography
        variant="body2"
        sx={{
          color: "text.secondary",
        }}
      >
        {t("noHealthCheck")}
      </Typography>
    );
  }
  if (!integration.health) {
    return (
      <Typography
        variant="body2"
        sx={{
          color: "text.secondary",
        }}
      >
        {t("notChecked")}
      </Typography>
    );
  }
  if (integration.health.status === "unconfigured") {
    return <Chip label={t("unconfigured")} size="small" color="warning" variant="outlined" />;
  }
  if (integration.health.status === "down") {
    return (
      <Tooltip title={integration.health.error ?? t("unhealthy")}>
        <Chip label={t("down")} size="small" color="error" variant="outlined" />
      </Tooltip>
    );
  }
  return (
    <Typography
      variant="body2"
      sx={{
        color: "text.primary",
        fontWeight: 500,
      }}
    >
      {integration.health.responseTime != null
        ? `${t("up")} (${format.duration(integration.health.responseTime)})`
        : t("up")}
    </Typography>
  );
}

export function IntegrationList() {
  const t = useTranslations("adminIntegrations");
  const tCommon = useTranslations("common");
  const tShared = useTranslations("adminShared");
  const domainLabel = useDomainLabel();
  const locale = useLocale();
  const admin = useIntegrationAdmin();
  const owner = useAdminMutationOwner(admin.client);

  const { filters, updateFilters, resetFilters } = useCatalogFilters();
  const { search, domain: domainFilter, status: statusFilter, origin: originFilter } = filters;
  const showToast = useAdminToast();
  const [failure, setFailure] = useState<{ owner: typeof owner; message: string } | null>(null);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [togglingState, setTogglingState] = useState<{
    owner: typeof owner;
    ids: Set<string>;
  }>(() => ({ owner, ids: new Set() }));
  const togglingIds = togglingState.owner === owner ? togglingState.ids : new Set<string>();

  const { data: integrations = [], isLoading, isError, refetch } = useQuery(admin.queries.list());

  async function toggleIntegration(integrationId: string, enable: boolean) {
    setFailure(null);
    setTogglingState((prev) => {
      const next = new Set(prev.owner === owner ? prev.ids : undefined);
      next.add(integrationId);
      return { owner, ids: next };
    });
    try {
      await admin.toggle(integrationId, enable);
      if (owner.active) showToast(enable ? t("integrationEnabled") : t("integrationDisabled"));
    } catch (err) {
      if (owner.active)
        setFailure({
          owner,
          message: `${integrationId}: ${adminErrorText(err, t("operationFailed"))}`,
        });
    } finally {
      // A refused reload can still have saved the switch.
      void admin.refresh();
      if (owner.active)
        setTogglingState((prev) => {
          if (prev.owner !== owner) return prev;
          const next = new Set(prev.ids);
          next.delete(integrationId);
          return { owner, ids: next };
        });
    }
  }

  const reloadMutation = useIntegrationReload();

  const healthMutation = useMutation({
    mutationKey: ["integration-health-sweep", admin.apiUrl],
    retry: false,
    mutationFn: async () => {
      try {
        const data = await admin.healthSweep();
        void admin.refresh();
        if (owner.active) showToast(t("healthChecksCompleted", { count: data.count }));
      } catch (err) {
        if (owner.active) setFailure({ owner, message: t("healthChecksFailed") });
        throw err;
      }
    },
  });

  const allDomains = useMemo(
    () =>
      Array.from(new Set(integrations.flatMap((i) => i.domains)), (id) => ({
        id,
        label: domainLabel(id),
      })).sort((a, b) => a.label.localeCompare(b.label, locale)),
    [integrations, domainLabel, locale],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return integrations.filter((i) => {
      if (
        q &&
        !i.name.toLowerCase().includes(q) &&
        !i.id.toLowerCase().includes(q) &&
        !i.domains.some(
          (d) => d.toLowerCase().includes(q) || domainLabel(d).toLowerCase().includes(q),
        )
      )
        return false;
      if (domainFilter !== "all" && !i.domains.includes(domainFilter)) return false;
      if (originFilter !== "all") {
        if (originFilter === "built-in" && !i.isBuiltIn) return false;
        if (originFilter === "community" && i.isBuiltIn) return false;
      }
      if (statusFilter !== "all") {
        if (statusFilter === "enabled" && !isSwitchedOn(i.status)) return false;
        if (statusFilter === "disabled" && isSwitchedOn(i.status)) return false;
        if (statusFilter === "unhealthy" && !isUnhealthyStatus(i.status)) return false;
        if (statusFilter === "unconfigured" && i.status !== "unconfigured") return false;
      }
      return true;
    });
  }, [integrations, search, domainFilter, domainLabel, statusFilter, originFilter]);

  const { paged, setPage, paginationProps } = useClientPagination(filtered);

  function showStatus(status: StatusFilter) {
    updateFilters({ status: statusFilter === status ? "all" : status });
    setPage(0);
  }

  const counts = useMemo(() => {
    const enabled = integrations.filter((i) => isSwitchedOn(i.status)).length;
    const disabled = integrations.length - enabled;
    const unhealthy = integrations.filter((i) => isUnhealthyStatus(i.status)).length;
    const unconfigured = integrations.filter((i) => i.status === "unconfigured").length;
    return { enabled, disabled, unhealthy, unconfigured };
  }, [integrations]);

  if (isLoading) {
    return (
      <Stack
        sx={{
          gap: 2,
        }}
      >
        <AdminPageHeader title={t("integrations")} />
        <Stack
          direction="row"
          sx={{
            gap: 1,
          }}
        >
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} variant="rounded" width={100} height={24} />
          ))}
        </Stack>
        <Skeleton variant="rounded" height={48} />
        {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
          <Skeleton key={i} variant="rounded" height={52} />
        ))}
      </Stack>
    );
  }

  if (isError) {
    return (
      <Stack sx={{ gap: 2 }}>
        <AdminPageHeader title={t("integrations")} />
        <CompactAlert
          severity="error"
          action={
            <Button size="small" color="inherit" onClick={() => void refetch()}>
              {tCommon("retry")}
            </Button>
          }
        >
          {t("failedToLoadIntegrations")}
        </CompactAlert>
      </Stack>
    );
  }

  return (
    <Stack
      sx={{
        gap: 2,
      }}
    >
      <AdminPageHeader
        title={t("integrations")}
        subtitle={
          <Box
            component="span"
            sx={{
              display: "flex",
              alignItems: "baseline",
              flexWrap: "wrap",
              columnGap: 1.5,
              rowGap: 0.25,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {(["all", "enabled", "disabled", "unhealthy", "unconfigured"] as const).map(
              (status) => {
                const count = status === "all" ? integrations.length : counts[status];
                if ((status === "unhealthy" || status === "unconfigured") && !count) return null;
                return (
                  <Box
                    component="button"
                    type="button"
                    key={status}
                    aria-pressed={statusFilter === status}
                    onClick={() => showStatus(status)}
                    sx={{
                      background: "none",
                      border: 0,
                      cursor: "pointer",
                      p: 0,
                      minHeight: 28,
                      "@media (pointer: coarse)": { minHeight: 44 },
                      font: "inherit",
                      fontWeight: status === statusFilter || status === "unhealthy" ? 650 : 400,
                      color:
                        status === "unhealthy"
                          ? "var(--mui-palette-Alert-errorColor)"
                          : status === statusFilter
                            ? "text.primary"
                            : "text.secondary",
                      textDecoration:
                        status === statusFilter && status !== "all" ? "underline" : "none",
                      textUnderlineOffset: 4,
                      "&:hover": { textDecoration: "underline" },
                    }}
                  >
                    {t(status === "all" ? "totalCount" : `${status}Count`, { count })}
                  </Box>
                );
              },
            )}
          </Box>
        }
        actions={
          <>
            <Button
              variant="outlined"
              size="small"
              startIcon={
                healthMutation.isPending ? <CircularProgress size={14} /> : <HealthAndSafetyIcon />
              }
              onClick={() => {
                setFailure(null);
                healthMutation.mutate();
              }}
              disabled={healthMutation.isPending || reloadMutation.isPending}
            >
              {t("runHealthChecks")}
            </Button>
            <Tooltip title={t("catalogActions")}>
              <IconButton
                aria-label={t("catalogActions")}
                aria-haspopup="menu"
                aria-expanded={!!menu}
                onClick={(event) => setMenu(event.currentTarget)}
              >
                <MoreHorizIcon />
              </IconButton>
            </Tooltip>
            <Menu anchorEl={menu} open={!!menu} onClose={() => setMenu(null)}>
              <MenuItem
                component={Link}
                href="/admin/integrations/bulk"
                onClick={() => setMenu(null)}
                sx={{ gap: 1 }}
              >
                <TuneIcon fontSize="small" />
                {t("bulkConfigure")}
              </MenuItem>
              <MenuItem
                sx={{ gap: 1 }}
                disabled={reloadMutation.isPending || healthMutation.isPending}
                onClick={() => {
                  setMenu(null);
                  setFailure(null);
                  reloadMutation.mutate(undefined, {
                    onSuccess: () =>
                      owner.active && showToast(t("reloadJobQueuedCheckActivity"), "info"),
                    onError: () => {
                      if (owner.active) setFailure({ owner, message: t("reloadFailed") });
                    },
                  });
                }}
              >
                <RefreshIcon fontSize="small" />
                {t("reloadAll")}
              </MenuItem>
            </Menu>
          </>
        }
      />
      {failure?.owner === owner && <CompactAlert severity="error">{failure.message}</CompactAlert>}
      <SafeModeNotice />
      <AdminTableSurface
        toolbar={
          <CatalogFilters
            applied={[
              domainFilter === "all" ? "" : domainLabel(domainFilter),
              statusFilter === "all" ? "" : t(statusFilter),
              originFilter === "all"
                ? ""
                : t(originFilter === "built-in" ? "builtIn" : "community"),
            ]}
            label={t("searchIntegrations")}
            placeholder={t("searchByNameIdDomain")}
            value={search}
            onChange={(value) => {
              updateFilters({ search: value });
              setPage(0);
            }}
            filtered={
              !!search || domainFilter !== "all" || statusFilter !== "all" || originFilter !== "all"
            }
            onClear={() => {
              resetFilters();
              setPage(0);
            }}
          >
            <TextField
              select
              label={t("domains")}
              value={domainFilter}
              onChange={(event) => {
                updateFilters({ domain: event.target.value });
                setPage(0);
              }}
            >
              <MenuItem value="all">{t("allDomains")}</MenuItem>
              {allDomains.map(({ id, label }) => (
                <MenuItem key={id} value={id}>
                  {label}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              select
              label={tShared("status")}
              value={statusFilter}
              onChange={(event) => {
                updateFilters({ status: event.target.value as StatusFilter });
                setPage(0);
              }}
            >
              <MenuItem value="all">{t("allStatuses")}</MenuItem>
              <MenuItem value="enabled">{t("enabled")}</MenuItem>
              <MenuItem value="disabled">{t("disabled")}</MenuItem>
              <MenuItem value="unhealthy">{t("unhealthy")}</MenuItem>
              <MenuItem value="unconfigured">{t("unconfigured")}</MenuItem>
            </TextField>
            <TextField
              select
              label={t("origin")}
              value={originFilter}
              onChange={(event) => {
                updateFilters({ origin: event.target.value as OriginFilter });
                setPage(0);
              }}
            >
              <MenuItem value="all">{t("allOrigins")}</MenuItem>
              <MenuItem value="built-in">{t("builtIn")}</MenuItem>
              <MenuItem value="community">{t("community")}</MenuItem>
            </TextField>
          </CatalogFilters>
        }
        pagination={<AdminTablePagination {...paginationProps} />}
      >
        <AdminCatalogTable
          label={t("integrations")}
          columns={{
            name: t("name"),
            status: t("health"),
            details: t("domains"),
            meta: t("origin"),
            trailing: t("enabled"),
          }}
        >
          {filtered.length === 0 && (
            <TableEmptyState colSpan={5} message={t("noIntegrationsMatchYourFilters")} />
          )}
          {paged.map((integration) => (
            <AdminCatalogRow
              key={integration.id}
              name={
                <AdminCatalogIdentity
                  id={integration.id}
                  version={integration.version}
                  badge={<LoadStateChip integration={integration} />}
                >
                  <Link href={`/admin/integrations/${integration.id}`}>{integration.name}</Link>
                </AdminCatalogIdentity>
              }
              status={
                <Stack direction="row" sx={{ alignItems: "center", gap: 1 }}>
                  <IntegrationStatusDot size={8} status={integration.status} />
                  <HealthCell integration={integration} />
                </Stack>
              }
              details={
                <Stack>
                  <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap" }}>
                    {integration.domains.map((domain) => (
                      <DomainChip key={domain} domain={domain} />
                    ))}
                  </Stack>
                  {integration.recipients.length > 0 && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {integration.recipients.length > 2
                        ? t("asksMore", {
                            names: integration.recipients.slice(0, 2).join(", "),
                            count: integration.recipients.length - 2,
                          })
                        : t("asks", { names: integration.recipients.join(", ") })}
                    </Typography>
                  )}
                </Stack>
              }
              meta={
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {integration.isBuiltIn ? t("builtIn") : t("community")}
                </Typography>
              }
              trailing={
                <Tooltip
                  title={
                    integration.loadState === "disabled"
                      ? t("extensionDisabledChipDetail")
                      : isSwitchedOn(integration.status)
                        ? t("disableIntegration")
                        : t("enableIntegration")
                  }
                >
                  <span>
                    <Switch
                      slotProps={{ input: { "aria-label": integration.name } }}
                      checked={isSwitchedOn(integration.status)}
                      disabled={
                        togglingIds.has(integration.id) || integration.loadState === "disabled"
                      }
                      onChange={(e) => toggleIntegration(integration.id, e.target.checked)}
                    />
                  </span>
                </Tooltip>
              }
            />
          ))}
        </AdminCatalogTable>
      </AdminTableSurface>
    </Stack>
  );
}
