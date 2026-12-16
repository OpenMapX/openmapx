"use client";

import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import { getProvidedCapabilityNames } from "@openmapx/core/api-admin-sdk";
import {
  CONTROL_PLANE_SERVICE_IDS,
  type AdminServiceDetail as ServiceDetailData,
} from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useServiceConfig, useServiceDetail } from "@/hooks/useServices";
import { useAdminTranslations } from "@/lib/admin/adminTranslator";
import { serviceActionReason } from "@/lib/admin/serviceAdmin";
import { useAdminTab } from "@/lib/admin/useAdminQueryState";
import { useActivityClient } from "../activity/activityQueries";
import { StatusBadge } from "../integrations/StatusBadge";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { CompactAlert } from "../shared/CompactAlert";
import { MetaRow } from "../shared/MetaRow";
import { statusColor, useServiceStatusLabel } from "../shared/ServiceStatusChip";
import { ServiceConfigForm } from "./ServiceConfigForm";
import { ServiceCredentials } from "./ServiceCredentials";
import { ServiceHealthLabel } from "./ServiceHealthLabel";
import { ServiceLogsPanel } from "./ServiceLogsPanel";
import { ServiceDriftChip, ServiceRuntimeCard } from "./ServiceRuntime";

function OverviewTab({ data }: { data: ServiceDetailData }) {
  const t = useAdminTranslations("adminServices");
  const { manifest } = data;

  return (
    <Stack
      sx={{
        gap: 2,
      }}
    >
      <ServiceRuntimeCard service={data} />
      <Accordion variant="outlined" disableGutters>
        <AccordionSummary>{t("technicalMetadata")}</AccordionSummary>
        <AccordionDetails>
          <Stack
            sx={{
              gap: 1,
            }}
          >
            <MetaRow
              label={t("id")}
              value={
                <Typography
                  variant="body2"
                  sx={{
                    fontFamily: "monospace",
                  }}
                >
                  {manifest.id}
                </Typography>
              }
            />
            <MetaRow label={t("version")} value={manifest.version} />
            <MetaRow label={t("author")} value={manifest.author} />
            <MetaRow label={t("license")} value={manifest.license} />
            <MetaRow label={t("platform")} value={manifest.platform} />
            {manifest.homepage && (
              <Stack
                direction="row"
                sx={{
                  gap: 1,
                  alignItems: "center",
                }}
              >
                <Typography
                  variant="body2"
                  sx={{
                    color: "text.secondary",
                    minWidth: 130,
                    flexShrink: 0,
                  }}
                >
                  {t("homepage")}
                </Typography>
                <Chip
                  label={manifest.homepage}
                  component="a"
                  href={safeHref(manifest.homepage)}
                  target="_blank"
                  rel="noopener noreferrer"
                  size="small"
                  variant="outlined"
                  icon={<OpenInNewIcon sx={{ fontSize: "0.85rem !important" }} />}
                  clickable
                  sx={{ fontSize: "0.7rem", maxWidth: 300 }}
                />
              </Stack>
            )}
            <MetaRow
              label={t("directory")}
              value={
                <Typography
                  variant="body2"
                  sx={{
                    fontFamily: "monospace",
                    wordBreak: "break-all",
                  }}
                >
                  {data.directory}
                </Typography>
              }
            />
          </Stack>
        </AccordionDetails>
      </Accordion>
      {manifest.provides && manifest.provides.length > 0 && (
        <Card variant="outlined">
          <CardContent>
            <Typography
              variant="subtitle2"
              gutterBottom
              sx={{
                color: "text.secondary",
              }}
            >
              {t("provides")}
            </Typography>
            <Stack
              direction="row"
              sx={{
                gap: 0.5,
                flexWrap: "wrap",
              }}
            >
              {getProvidedCapabilityNames(manifest.provides).map((p) => (
                <Chip
                  key={p}
                  label={p}
                  size="small"
                  variant="outlined"
                  sx={{ fontFamily: "monospace", fontSize: "0.7rem" }}
                />
              ))}
            </Stack>
          </CardContent>
        </Card>
      )}
      {manifest.consumes && manifest.consumes.length > 0 && (
        <Card variant="outlined">
          <CardContent>
            <Typography
              variant="subtitle2"
              gutterBottom
              sx={{
                color: "text.secondary",
              }}
            >
              {t("consumes")}
            </Typography>
            <Stack
              sx={{
                gap: 0.75,
              }}
            >
              {manifest.consumes.map((c) => (
                <Stack
                  key={`${c.type}::${c.mountAt}`}
                  direction="row"
                  sx={{
                    gap: 1,
                    alignItems: "center",
                  }}
                >
                  <Chip
                    label={c.type}
                    size="small"
                    variant="outlined"
                    sx={{ fontFamily: "monospace", fontSize: "0.7rem" }}
                  />
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t.rich("mountedAt", {
                      path: c.mountAt,
                      hasFile: String(Boolean(c.targetFilename)),
                      file: c.targetFilename ?? "",
                      readOnly: String(c.readOnly === true),
                      optional: String(c.required === false),
                      code: (chunks) => <code style={{ fontFamily: "monospace" }}>{chunks}</code>,
                    })}
                  </Typography>
                </Stack>
              ))}
            </Stack>
          </CardContent>
        </Card>
      )}
      {manifest.envVars && manifest.envVars.length > 0 && (
        <Accordion variant="outlined" disableGutters>
          <AccordionSummary>{t("environmentVariables")}</AccordionSummary>
          <AccordionDetails>
            <Stack
              sx={{
                gap: 0.75,
              }}
            >
              {manifest.envVars.map((v) => (
                <Stack
                  key={v.name}
                  direction={{ xs: "column", sm: "row" }}
                  sx={{
                    gap: 1,
                    alignItems: "flex-start",
                  }}
                >
                  <Typography
                    variant="body2"
                    sx={{
                      fontFamily: "monospace",
                      fontWeight: 500,
                      minWidth: { sm: 200 },
                      overflowWrap: "anywhere",
                      flexShrink: 0,
                    }}
                  >
                    {v.name}
                  </Typography>
                  <Stack
                    sx={{
                      gap: 0.25,
                    }}
                  >
                    {v.description && (
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.secondary",
                        }}
                      >
                        {v.description}
                      </Typography>
                    )}
                    {v.default !== undefined && (
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.disabled",
                        }}
                      >
                        {t.rich("defaultValue", {
                          value: String(v.default),
                          code: (chunks) => (
                            <code style={{ fontFamily: "monospace" }}>{chunks}</code>
                          ),
                        })}
                      </Typography>
                    )}
                  </Stack>
                  <Chip
                    label={v.required ? t("variableRequired") : t("variableOptional")}
                    size="small"
                    color={v.required ? "default" : "info"}
                    variant="outlined"
                    sx={{ fontSize: "0.65rem", flexShrink: 0 }}
                  />
                </Stack>
              ))}
            </Stack>
          </AccordionDetails>
        </Accordion>
      )}
      {manifest.exposure && (
        <Card variant="outlined">
          <CardContent>
            <Typography
              variant="subtitle2"
              gutterBottom
              sx={{
                color: "text.secondary",
              }}
            >
              {t("exposure")}
            </Typography>
            <Stack
              sx={{
                gap: 1,
              }}
            >
              {manifest.exposure.hostPorts && manifest.exposure.hostPorts.length > 0 && (
                <Stack
                  sx={{
                    gap: 0.5,
                  }}
                >
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t("hostPorts")}
                  </Typography>
                  {manifest.exposure.hostPorts.map((p) => (
                    <Typography
                      key={`${p.host}:${p.container}`}
                      variant="body2"
                      sx={{
                        fontFamily: "monospace",
                      }}
                    >
                      {p.host}:{p.container}/{p.protocol ?? "tcp"}
                    </Typography>
                  ))}
                </Stack>
              )}
              {manifest.exposure.proxy?.enabled && (
                <Stack
                  sx={{
                    gap: 0.5,
                  }}
                >
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t("reverseProxy")}
                  </Typography>
                  {manifest.exposure.proxy.pathPrefix && (
                    <Typography
                      variant="body2"
                      sx={{
                        fontFamily: "monospace",
                      }}
                    >
                      {t("pathPrefix", { path: manifest.exposure.proxy.pathPrefix })}
                    </Typography>
                  )}
                </Stack>
              )}
            </Stack>
          </CardContent>
        </Card>
      )}
    </Stack>
  );
}

function ConfigTab({ data }: { data: ServiceDetailData }) {
  const t = useAdminTranslations("adminServices");
  const { manifest } = data;
  // Persisted config from `service_config` table (separate query from the
  // manifest itself so the config tab doesn't refetch the full LoadedService).
  const configQuery = useServiceConfig(manifest.id);

  if (!manifest.configSchema) {
    return (
      <CompactAlert severity="info" variant="outlined">
        {t("noConfigschemaDeclaredForThis")}
      </CompactAlert>
    );
  }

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
          {t("configuration")}
        </Typography>
        <ServiceConfigForm
          serviceId={manifest.id}
          schema={manifest.configSchema}
          resolvedConfig={configQuery.data?.resolvedConfig ?? {}}
          envPrefix={configQuery.data?.envPrefix}
          ownership={configQuery.data?.ownership}
        />
      </CardContent>
    </Card>
  );
}

function ManifestTab({ data }: { data: ServiceDetailData }) {
  const t = useAdminTranslations("adminServices");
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
          {t("rawManifestServiceJson")}
        </Typography>
        <Box
          component="pre"
          sx={{
            m: 0,
            p: 1.5,
            bgcolor: "action.hover",
            borderRadius: 1,
            fontFamily: "monospace",
            fontSize: "0.78rem",
            lineHeight: 1.6,
            overflow: "auto",
            maxHeight: 600,
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
          }}
        >
          {JSON.stringify(data.manifest, null, 2)}
        </Box>
      </CardContent>
    </Card>
  );
}

interface ServiceDetailProps {
  id: string;
}

export function ServiceDetail({ id }: ServiceDetailProps) {
  const { apiUrl } = useActivityClient();
  return <ServiceDetailView key={JSON.stringify([apiUrl, id])} id={id} />;
}

function ServiceDetailView({ id }: ServiceDetailProps) {
  const t = useAdminTranslations("adminServices");
  const tCommon = useTranslations("common");
  const statusLabel = useServiceStatusLabel();
  const tabs = [
    t("tabOverview"),
    t("tabConfiguration"),
    t("tabCredentials"),
    t("tabLogs"),
    t("tabManifest"),
  ];
  const [tab, setTab] = useAdminTab([
    "overview",
    "configuration",
    "credentials",
    "logs",
    "manifest",
  ]);
  const { data, isLoading, isError, refetch } = useServiceDetail(id);

  if (isLoading) {
    return (
      <Box
        sx={{
          display: "flex",
          justifyContent: "center",
          py: 8,
        }}
      >
        <CircularProgress />
      </Box>
    );
  }

  if (isError || !data) {
    return (
      <Stack sx={{ gap: 2 }}>
        <AdminPageHeader
          title={id}
          backHref="/admin/system/services"
          backLabel={t("backToServices")}
        />
        <CompactAlert
          severity="error"
          action={
            <Button size="small" color="inherit" onClick={() => void refetch()}>
              {tCommon("retry")}
            </Button>
          }
        >
          {t("failedToLoadServiceDetails")}
        </CompactAlert>
      </Stack>
    );
  }

  const { manifest } = data;
  const logsReason = serviceActionReason(data.actions?.logs, t);

  function handleTabChange(_: React.SyntheticEvent, value: number) {
    setTab(value);
  }

  return (
    <Stack
      sx={{
        gap: 2,
      }}
    >
      <AdminPageHeader
        title={manifest.name}
        backHref="/admin/system/services"
        backLabel={t("backToServices")}
        subtitle={t("idVVersion", { id: manifest.id, version: manifest.version })}
        badges={
          <>
            <StatusBadge quality={manifest.quality} />
            <Tooltip title={t("containerStatus", { statusLabel: statusLabel(data.status) })}>
              <Chip
                label={statusLabel(data.status)}
                size="small"
                color={statusColor(data.status)}
                variant="outlined"
              />
            </Tooltip>
            <ServiceDriftChip drift={data.drift} serviceId={manifest.id} />
            <ServiceHealthLabel health={data.health} />
            {!data.enabled && <Chip label={t("disabled")} size="small" variant="outlined" />}
          </>
        }
        actions={
          (CONTROL_PLANE_SERVICE_IDS as readonly string[]).includes(manifest.id) && (
            <Button component={Link} href="/admin/system/updates" size="small" sx={{ px: 0.75 }}>
              {t("updates")}
            </Button>
          )
        }
      />
      {manifest.description && (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {manifest.description}
        </Typography>
      )}
      <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
        {t.rich("lifecycleOnHost", {
          serviceId: manifest.id,
          code: (chunks) => (
            <Box component="code" sx={{ fontFamily: "monospace", fontSize: "0.8rem" }}>
              {chunks}
            </Box>
          ),
        })}
      </Typography>
      {data.acquisition?.state === "unavailable" && (
        <CompactAlert severity="warning">
          {t("operationsAgentIsUnavailableService")}
          <Button onClick={() => void refetch()} size="small">
            {tCommon("retry")}
          </Button>
        </CompactAlert>
      )}
      {manifest.id === "dawarich-app" && (
        <CompactAlert severity="info">
          <Typography variant="subtitle2">{t("managedDawarichSetup")}</Typography>
          {t.rich("dawarichOnHost", { code: (chunks) => <code>{chunks}</code> })}
        </CompactAlert>
      )}
      <Divider />
      <Box>
        <Tabs
          aria-label={manifest.name}
          value={tab}
          onChange={handleTabChange}
          sx={{ borderBottom: 1, borderColor: "divider", mb: 3 }}
          variant="scrollable"
          scrollButtons="auto"
        >
          {tabs.map((label, index) => (
            <Tab
              id={`service-tab-${index}`}
              aria-controls={`service-panel-${index}`}
              key={label}
              label={label}
              disabled={index === 3 && Boolean(logsReason)}
            />
          ))}
        </Tabs>

        <div role="tabpanel" id={`service-panel-${tab}`} aria-labelledby={`service-tab-${tab}`}>
          {tab === 0 && <OverviewTab data={data} />}
          {tab === 1 && <ConfigTab data={data} />}
          {tab === 2 && <ServiceCredentials serviceId={data.manifest.id} />}
          {tab === 3 &&
            (logsReason ? (
              <CompactAlert severity="warning">{logsReason}</CompactAlert>
            ) : (
              <ServiceLogsPanel serviceId={id} serviceName={manifest.name} />
            ))}
          {tab === 4 && <ManifestTab data={data} />}
        </div>
      </Box>
    </Stack>
  );
}
