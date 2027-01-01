"use client";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ListItemButton from "@mui/material/ListItemButton";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { ADVANCED_OPERATION_IDS, OSM_OPERATION_IDS } from "@/lib/admin/adminDataNavigation";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { ADMIN_DESTINATIONS, adminDestinations } from "@/lib/admin/adminNavigation";
import { serviceAdminQueries } from "@/lib/admin/serviceAdmin";
import { useAdminQueryState } from "@/lib/admin/useAdminQueryState";
import { DataOperationLauncher } from "../operations/DataOperationLauncher";
import { AmbientPlacesMaintenance } from "../services/AmbientPlacesMaintenance";
import { DataInventorySection } from "../services/DataInventorySection";
import { NotablePlacesMaintenance } from "../services/NotablePlacesMaintenance";
import { OsmExtractDetails } from "../services/OsmExtractDetails";
import { OvertureMaintenance } from "../services/OvertureMaintenance";
import { SearchIndexMaintenance } from "../services/SearchIndexMaintenance";
import { useAdminNavigationAccess } from "../shared/AdminNavigationContext";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { HostedDataTopics } from "../shared/HostedDataTopics";
import { useDataHashRedirect } from "./useDataHashRedirect";

export type DataTopic = "overview" | "osm" | "overture" | "search" | "operations";
export function DataWorkspace({ topic = "overview" }: { topic?: DataTopic }) {
  const { apiUrl } = useActivityClient();
  const t = useTranslations("adminNavigation");
  useDataHashRedirect(topic === "overview");
  const destination = ADMIN_DESTINATIONS.find(
    (entry) => entry.href === `/admin/data${topic === "overview" ? "" : `/${topic}`}`,
  );
  return (
    <Stack key={`${apiUrl}:${topic}`} sx={{ gap: 2 }}>
      <AdminPageHeader
        title={t(`destinations.${destination?.id ?? "data"}.label`)}
        subtitle={t(`destinations.${destination?.id ?? "data"}.description`)}
      />
      {topic === "overview" && <DataDirectory />}
      {topic === "osm" && <OsmWorkspace />}
      {topic === "overture" && (
        <div id="operation-overture-sync">
          {["overture-pull", "overture-ingest", "overture-extract", "overture-conflate"].map(
            (id) => (
              <span id={`operation-${id}`} key={id} />
            ),
          )}
          <OvertureMaintenance apiUrl={apiUrl} />
        </div>
      )}
      {topic === "search" && (
        <>
          <div id="operation-search-index-build">
            <SearchIndexMaintenance apiUrl={apiUrl} />
          </div>
          <AmbientPlacesMaintenance apiUrl={apiUrl} />
          <div id="operation-notable-places-build">
            <NotablePlacesMaintenance apiUrl={apiUrl} />
          </div>
        </>
      )}
      {topic === "operations" && <DataOperationLauncher operationIds={ADVANCED_OPERATION_IDS} />}
    </Stack>
  );
}
const code = (chunks: ReactNode) => <code>{chunks}</code>;
function DataDirectory() {
  const ta = useTranslations("adminShared");
  const tCommon = useTranslations("common");
  const { client, apiUrl } = useActivityClient();
  // No domain-specific status subscriptions or polling on the directory.
  const access = useAdminNavigationAccess();
  const t = useTranslations("adminNavigation");
  const query = useQuery({
    ...serviceAdminQueries(client, apiUrl).data(),
    enabled: access.role === "admin" && access.selfHosted !== false,
  });
  const destinations = adminDestinations(access).filter(
    (entry) => entry.workspace === "data" && entry.id !== "data",
  );
  const groups = [
    ["acquire", ["osm", "overture", "transit", "conditions"]],
    ["build", ["search", "operations"]],
    ["check", ["coverage"]],
  ] as const;
  const builds = query.data?.builds ?? [];
  const transit = query.data?.motisTransitous;
  if (access.selfHosted === false) return <HostedDataTopics showHeader={false} />;
  return (
    <Stack sx={{ gap: 1 }}>
      {query.isError && (
        <Alert
          severity="warning"
          action={<Button onClick={() => void query.refetch()}>{tCommon("retry")}</Button>}
        >
          {ta("inventorySummaryIsUnavailableOpen")}
        </Alert>
      )}
      <Box component="nav" aria-label={t("dataDirectory")} sx={{ overflowWrap: "anywhere" }}>
        {groups.map(([group, ids]) => {
          const links = destinations.filter((entry) => ids.some((id) => id === entry.id));
          return (
            links.length > 0 && (
              <Box component="section" key={group} sx={{ mt: 2 }}>
                <Typography
                  component="h2"
                  variant="subtitle2"
                  sx={{ pb: 1, borderBottom: 1, borderColor: "divider" }}
                >
                  {t(group)}
                </Typography>
                {links.map((entry) => (
                  <ListItemButton
                    component={Link}
                    href={entry.href}
                    key={entry.id}
                    sx={{
                      gap: 1.5,
                      py: 1.25,
                      px: 0.5,
                      "&:not(:last-child)": { borderBottom: 1, borderColor: "divider" },
                    }}
                  >
                    <Stack sx={{ flex: 1, minWidth: 0, gap: 0.25 }}>
                      <Typography variant="subtitle1">
                        {t(`destinations.${entry.id}.label`)}
                      </Typography>
                      <Typography variant="body2" sx={{ color: "text.secondary" }}>
                        {t(`destinations.${entry.id}.description`)}
                      </Typography>
                      {entry.id === "osm" && query.data && (
                        <Typography variant="body2">
                          {query.data.osm.unavailable
                            ? ta("inventoryUnavailable")
                            : t("extractCount", { count: query.data.osm.total })}
                        </Typography>
                      )}
                      {entry.id === "transit" && transit && (
                        <Typography variant="body2">
                          {t("transitStatus", { state: transit.capabilityState })}
                        </Typography>
                      )}
                      {entry.id === "operations" && builds.length > 0 && (
                        <Typography variant="body2">
                          {t("buildSummary", {
                            count: builds.filter((build) => build.readiness === "ready").length,
                            total: builds.length,
                          })}
                        </Typography>
                      )}
                    </Stack>
                    <ChevronRightIcon fontSize="small" color="action" />
                  </ListItemButton>
                ))}
              </Box>
            )
          );
        })}
      </Box>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t.rich("hostDataTransfer", { code })}
      </Typography>
    </Stack>
  );
}
function OsmWorkspace() {
  const ta = useTranslations("adminShared");
  const tCommon = useTranslations("common");
  const { client, apiUrl } = useActivityClient();
  const { params, update } = useAdminQueryState();
  const serviceText = useTranslations("adminServices");
  const format = useAdminFormat();
  const [selectedId, setSelectedId] = useState<string>();
  const raw = params.get("offset") ?? "0";
  const offset = /^\d{1,7}$/.test(raw) ? Math.min(Number(raw), 1000000) : 0;
  const query = useQuery({
    ...serviceAdminQueries(client, apiUrl).data({ osmLimit: 50, osmOffset: offset }),
    refetchInterval: 30000,
  });
  const osm = query.data?.osm;
  // The host supplies header provenance only for an unambiguous single extract.
  const single =
    osm && !osm.unavailable && osm.total === 1 && osm.offset === 0 && osm.items.length === 1;
  const selected =
    osm && !osm.unavailable
      ? single
        ? osm.items[0]
        : osm.items.find((item) => item.artifactId === selectedId)
      : undefined;
  return (
    <Stack sx={{ gap: 2, overflowWrap: "anywhere" }}>
      {query.isError && (
        <Alert
          severity="error"
          action={<Button onClick={() => void query.refetch()}>{tCommon("retry")}</Button>}
        >
          {ta("failedToLoadDataInventory")}
        </Alert>
      )}
      {query.isLoading && <Typography>{ta("loadingInventory")}</Typography>}
      {selected && (
        <Stack sx={{ gap: 0.5 }}>
          <Typography component="h2" variant="subtitle1">
            {selected.region ?? serviceText("regionNotRecorded")}
          </Typography>
          <Typography variant="body2">
            {selected.filename} ({format.bytes(selected.sizeBytes)}){", "}
            {serviceText("fingerprintStatus", { state: selected.fingerprintState })}
          </Typography>
          {single ? (
            <OsmExtractDetails extract={query.data?.osmExtract} />
          ) : (
            <Typography variant="body2">
              {serviceText("fileModified", { when: format.dateTime(selected.modifiedAt) })}
            </Typography>
          )}
        </Stack>
      )}
      {osm && !osm.unavailable && osm.total > 1 && !selected && (
        <Typography variant="body2">{serviceText("chooseExtract")}</Typography>
      )}
      <DataOperationLauncher
        operationIds={OSM_OPERATION_IDS}
        region={selected?.region ?? undefined}
      />
      {query.data && (
        <DataInventorySection
          osm={query.data.osm}
          onSelect={setSelectedId}
          selectedId={selected?.artifactId}
          builds={query.data.builds}
          onPageChange={(value) => update({ offset: value ? String(value) : null }, "replace")}
        />
      )}
    </Stack>
  );
}
