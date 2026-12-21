"use client";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { serviceAdminQueries } from "@/lib/admin/serviceAdmin";
import { AdminJobLink } from "../activity/AdminJobLink";
import { notablePlacesStatusQueryKey } from "../services/NotablePlacesMaintenance";
import { overtureStatusQueryKey } from "../services/OvertureMaintenance";
import { searchIndexStatusQueryKey } from "../services/SearchIndexMaintenance";
import { useAdminToast } from "../shared/AdminToast";
import { AdminOperationCard } from "./AdminOperationCard";
import { useOperationHashSelection } from "./useOperationHashSelection";

export function DataOperationLauncher({
  operationIds,
  region,
}: {
  operationIds: readonly string[];
  region?: string;
}) {
  const locale = useLocale();
  const t = useTranslations("adminServices");
  const tCommon = useTranslations("common");
  const { client, apiUrl } = useActivityClient();
  const toast = useAdminToast();
  const catalog = useQuery({
    ...serviceAdminQueries(client, apiUrl).operations(),
    staleTime: 300000,
  });
  const operations =
    catalog.data?.operations
      .filter((op) => operationIds.includes(op.id))
      .map((op) => {
        if (op.id === "update")
          return {
            ...op,
            title: t("refreshSourceData"),
            description: t("refreshDescription"),
            fields: op.fields.map((field) => {
              switch (field.name) {
                case "region":
                  return { ...field, helpText: t("refreshRegion") };
                case "countries":
                  return {
                    ...field,
                    label: t("refreshCountries"),
                    helpText: t("refreshCountryHint"),
                  };
                case "failFast":
                  return { ...field, label: t("refreshFailFast") };
                default:
                  return field;
              }
            }),
          };
        if (locale === "en") return op;
        if (op.id === "clean" && op.confirmation)
          return {
            ...op,
            confirmation: { title: t("confirmCleanup"), message: t("cleanupWarning") },
          };
        return op;
      }) ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [lastJob, setLastJob] = useState<{ id: string; operation: string } | null>(null);
  const osm = operationIds.includes("download-osm");
  const groups = osm
    ? ([
        ["osmWorkflow", ["download-osm", "convert-overpass"]],
        ["glyphs", ["download-fonts"]],
      ] as const)
    : ([
        ["sourceMaintenance", ["update", "link"]],
        ["removeData", ["clean"]],
      ] as const);
  useOperationHashSelection(operationIds, setSelected);
  const operation = operations.find((op) => op.id === selected);
  return (
    <Stack sx={{ gap: 2 }}>
      {lastJob && (
        <Alert
          severity="info"
          action={
            <AdminJobLink
              id={lastJob.id}
              source="application"
              returnTo={osm ? "/admin/data/osm" : "/admin/data/operations"}
            >
              {t("inspectJob")}
            </AdminJobLink>
          }
        >
          {t("operationAcceptedInspectItsOutcome")}
          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {t("operationId", { id: lastJob.operation })} · <samp>{lastJob.id}</samp>
          </Typography>
        </Alert>
      )}
      {catalog.isError && (
        <Alert
          severity="error"
          action={<Button onClick={() => void catalog.refetch()}>{tCommon("retry")}</Button>}
        >
          {t("operationsAreUnavailable")}
        </Alert>
      )}
      {catalog.isLoading && <Typography>{t("loadingOperations")}</Typography>}
      {groups.map(([label, ids]) => {
        const entries = ids.flatMap((id) => operations.filter((op) => op.id === id));
        if (!entries.length) return null;
        return (
          <Stack
            key={label}
            component="section"
            sx={{ gap: 1, borderTop: 1, borderColor: "divider", pt: 1.5 }}
          >
            <Typography variant="subtitle1" component="h2" sx={{ fontWeight: 600 }}>
              {t(label)}
            </Typography>
            {label === "osmWorkflow" && (
              <Typography variant="body2" color="textSecondary">
                {t("osmSequence")}
              </Typography>
            )}
            {label === "removeData" && (
              <Typography variant="body2" color="textSecondary">
                {t("cleanupWarning")}
              </Typography>
            )}
            <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: "wrap" }}>
              {entries.map((op) => (
                <Button
                  id={`operation-${op.id}`}
                  key={op.id}
                  variant={selected === op.id ? "contained" : "outlined"}
                  color={op.risk === "destructive" ? "warning" : "primary"}
                  onClick={() => setSelected(selected === op.id ? null : op.id)}
                  aria-expanded={selected === op.id}
                >
                  {op.title}
                </Button>
              ))}
            </Stack>
            {operation && entries.includes(operation) && (
              <Box sx={{ maxWidth: 760, "& .MuiTextField-root": { maxWidth: 480 } }}>
                <AdminOperationCard
                  key={`${apiUrl}:${operation.id}`}
                  apiUrl={apiUrl}
                  operation={operation}
                  region={region}
                  refreshKeys={[
                    overtureStatusQueryKey(apiUrl),
                    searchIndexStatusQueryKey(apiUrl),
                    notablePlacesStatusQueryKey(apiUrl),
                  ]}
                  onQueued={(id) => {
                    setLastJob({ id, operation: operation.id });
                    toast(t("queuedTitleId", { title: operation.title, id }));
                  }}
                  onError={(message) => toast(message, "error")}
                />
              </Box>
            )}
          </Stack>
        );
      })}
    </Stack>
  );
}
