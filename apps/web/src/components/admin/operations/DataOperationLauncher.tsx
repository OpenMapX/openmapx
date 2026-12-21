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

export function DataOperationLauncher({ operationIds }: { operationIds: readonly string[] }) {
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
  const [lastJob, setLastJob] = useState<string | null>(null);
  useOperationHashSelection(operationIds, setSelected);
  const operation = operations.find((op) => op.id === selected);
  return (
    <Stack sx={{ gap: 2 }}>
      {lastJob && (
        <Alert
          severity="info"
          action={
            <AdminJobLink id={lastJob} source="application">
              {t("inspectJob")}
            </AdminJobLink>
          }
        >
          {t("operationAcceptedInspectItsOutcome")}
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
      <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: "wrap" }}>
        {operations.map((op) => (
          <Button
            id={`operation-${op.id}`}
            key={op.id}
            variant={selected === op.id ? "contained" : "outlined"}
            onClick={() => setSelected(selected === op.id ? null : op.id)}
            aria-expanded={selected === op.id}
          >
            {op.title}
          </Button>
        ))}
      </Stack>
      {operation && (
        <Box sx={{ maxWidth: 760, "& .MuiTextField-root": { maxWidth: 480 } }}>
          <AdminOperationCard
            key={`${apiUrl}:${operation.id}`}
            apiUrl={apiUrl}
            operation={operation}
            refreshKeys={[
              overtureStatusQueryKey(apiUrl),
              searchIndexStatusQueryKey(apiUrl),
              notablePlacesStatusQueryKey(apiUrl),
            ]}
            onQueued={(id) => {
              setLastJob(id);
              toast(t("queuedTitleId", { title: operation.title, id }));
            }}
            onError={(message) => toast(message, "error")}
          />
        </Box>
      )}
    </Stack>
  );
}
