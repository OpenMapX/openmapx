"use client";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { prefixedStorageKey } from "@openmapx/core";
import {
  applyAdminConfigurationMigration,
  exportAdminConfigurationMigration,
  getAdminConfigurationMigrationInventory,
  previewAdminConfigurationMigration,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import {
  type ConfigurationMigrationPreview,
  configurationMigrationDocumentSchema,
  configurationMigrationPreviewSchema,
} from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useAccountAdmin } from "@/lib/admin/accountAdmin";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useConfigSourceLabel } from "../shared/configSourceLabel";
import { CredentialTransferDialog } from "./CredentialTransferDialog";
import { discardStoredPreview } from "./credential-preview-storage";

import { downloadMigrationJson } from "./migration-json-download";
import { useMigrationScopeLifecycle } from "./useMigrationScopeLifecycle";
export function ConfigurationMigrationPanel() {
  const t = useTranslations("adminSettings.migration");
  const sourceLabel = useConfigSourceLabel();
  const tCommon = useTranslations("common");
  const { actorId } = useAccountAdmin();
  const format = useAdminFormat();
  const { client, apiUrl } = useActivityClient(),
    [preview, setPreview] = useState<ConfigurationMigrationPreview | null>(null),
    [failure, setFailure] = useState<"sessionUnavailable" | "notSettled" | "fileTooLarge" | null>(
      null,
    ),
    [result, setResult] = useState<{
      outcome: string;
      steps: Array<{ scope: string; id: string; status: string }>;
    } | null>(null),
    [busy, setBusy] = useState(false),
    [credentials, setCredentials] = useState(false),
    controller = useRef<AbortController | null>(null),
    epoch = useRef(0);
  const storageKey = prefixedStorageKey(
    "adminConfigurationMigrationPreview",
    JSON.stringify([apiUrl, actorId]),
  );
  const remember = (value: ConfigurationMigrationPreview) => {
    const metadata = configurationMigrationPreviewSchema.parse(value);
    setPreview(metadata);
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(metadata));
    } catch {
      /* Optional navigation cache. */
    }
  };
  useMigrationScopeLifecycle({
    apiUrl,
    actorId,
    storageKey,
    controller,
    epoch,
    onScopeChange: (scope) => {
      epoch.current++;
      controller.current?.abort();
      setPreview(null);
      try {
        const raw = sessionStorage.getItem(scope.storageKey);
        if (raw) {
          const value = configurationMigrationPreviewSchema.parse(JSON.parse(raw));
          if (Date.parse(value.expiresAt) > Date.now()) setPreview(value);
          else discardStoredPreview(scope.storageKey);
        }
      } catch {
        discardStoredPreview(scope.storageKey);
      }
      setResult(null);
      if (!scope.apiUrl || !scope.actorId) setFailure("sessionUnavailable");
    },
  });
  const inventory = useQuery({
    queryKey: ["admin", "migration-inventory", apiUrl, actorId],
    retry: false,
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(
        await getAdminConfigurationMigrationInventory({
          client,
          signal,
          maxJsonBytes: 1048576,
          maxErrorBytes: 65536,
        }),
      ),
  });
  const run = async (action: (signal: AbortSignal) => Promise<void>) => {
    controller.current?.abort();
    const current = new AbortController(),
      owner = epoch.current;
    controller.current = current;
    setBusy(true);
    setFailure(null);
    try {
      await action(current.signal);
    } catch {
      if (owner === epoch.current && !current.signal.aborted) setFailure("notSettled");
    } finally {
      if (owner === epoch.current) setBusy(false);
    }
  };

  const apply = async () =>
    run(async (signal) => {
      if (!preview) return;
      const body = {
        previewId: preview.previewId,
        fingerprint: preview.fingerprint,
      };
      const value = unwrapAdminResponse(
        await applyAdminConfigurationMigration(
          body,
          { "idempotency-key": crypto.randomUUID() },
          { client, signal, maxJsonBytes: 1048576, maxErrorBytes: 65536 },
        ),
      );
      if (!signal.aborted) {
        setResult(value);
        setPreview(null);
        discardStoredPreview(storageKey);
        void inventory.refetch();
      }
    });
  return (
    <Stack sx={{ gap: 3, minWidth: 0, overflowWrap: "anywhere" }}>
      {failure && <Alert severity="error">{t(failure)}</Alert>}
      <Stack component="section" sx={{ gap: 1, alignItems: "start" }}>
        <Typography component="h2" variant="subtitle1">
          {t("exportTitle")}
        </Typography>
        <Typography variant="body2">{t("scope")}</Typography>
        {inventory.isError && (
          <Alert
            severity="error"
            action={
              <Button disabled={inventory.isFetching} onClick={() => void inventory.refetch()}>
                {tCommon("retry")}
              </Button>
            }
          >
            {t("inventoryUnavailable")}
          </Alert>
        )}
        {inventory.data && (
          <Typography>
            {t("inventorySummary", {
              fields: inventory.data.fields.filter((f) => f.included).length,
              prerequisites: inventory.data.document.prerequisites.length,
            })}
          </Typography>
        )}
        <Button
          variant="outlined"
          disabled={busy || !inventory.data}
          onClick={() =>
            void run(async (signal) => {
              downloadMigrationJson(
                unwrapAdminResponse(
                  await exportAdminConfigurationMigration({
                    client,
                    signal,
                    maxJsonBytes: 1048576,
                    maxErrorBytes: 65536,
                  }),
                ),
                "openmapx-configuration.json",
              );
            })
          }
        >
          {t("export")}
        </Button>
      </Stack>
      <Stack
        component="section"
        sx={{ gap: 1, alignItems: "start", borderTop: 1, borderColor: "divider", pt: 2 }}
      >
        <Typography component="h2" variant="subtitle1">
          {t("reviewTitle")}
        </Typography>
        <Typography variant="body2">{t("approval")}</Typography>
        <Typography variant="body2" id="configuration-limits" sx={{ color: "text.secondary" }}>
          {t("limits", { fields: 1000, groups: 512, keys: 512 })}
        </Typography>
        <Button
          component="label"
          aria-describedby="configuration-limits"
          variant="outlined"
          disabled={busy}
        >
          {t("review")}
          <input
            type="file"
            hidden
            accept="application/json,.json"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              setPreview(null);
              setResult(null);
              discardStoredPreview(storageKey);
              if (file.size > 1048576) {
                setFailure("fileTooLarge");
                return;
              }
              void run(async (signal) => {
                const document = configurationMigrationDocumentSchema.parse(
                    JSON.parse(await file.text()),
                  ),
                  response = unwrapAdminResponse(
                    await previewAdminConfigurationMigration(
                      document,
                      { "idempotency-key": crypto.randomUUID() },
                      { client, signal, maxJsonBytes: 1048576, maxErrorBytes: 65536 },
                    ),
                  );
                if (!signal.aborted) remember(configurationMigrationPreviewSchema.parse(response));
              });
            }}
          />
        </Button>
        {preview && (
          <>
            <Typography>
              {t("previewSummary", {
                count: preview.changes.length,
                time: format.time(preview.expiresAt),
              })}
            </Typography>
            {preview.changes.map((change) => (
              <Typography
                key={JSON.stringify([change.scope, change.id, change.keys])}
                variant="body2"
              >
                {change.scope}/{change.id} · {change.keys.join(", ")}
              </Typography>
            ))}
            {preview.prerequisites.map((p) => (
              <Alert key={`${p.scope}:${p.id}:${p.key}:${p.reason}:${p.source}`} severity="info">
                {t("prerequisite", {
                  scope: p.scope,
                  target: p.key ? `${p.id}/${p.key}` : p.id,
                  reason: p.reason,
                  sourceLabel: sourceLabel(p.source),
                })}
              </Alert>
            ))}
            {preview.denials.map((d) => (
              <Alert severity="error" key={d}>
                {d}
              </Alert>
            ))}
            <Button
              disabled={
                busy || !!preview.denials.length || Date.parse(preview.expiresAt) <= Date.now()
              }
              onClick={() => {
                void apply();
              }}
            >
              {t("apply")}
            </Button>
          </>
        )}
        {result && (
          <Alert severity={result.outcome === "applied" ? "success" : "warning"}>
            {t("outcome", {
              outcome: result.outcome,
              steps: result.steps
                .map((s) => t("step", { target: `${s.scope}/${s.id}`, status: s.status }))
                .join("; "),
            })}
          </Alert>
        )}
      </Stack>
      <Stack
        component="section"
        sx={{ gap: 1, alignItems: "start", borderTop: 1, borderColor: "divider", pt: 2 }}
      >
        <Typography component="h2" variant="subtitle1">
          {t("credentialTitle")}
        </Typography>
        <Typography variant="body2">{t("credentialHelp")}</Typography>
        <Button variant="outlined" onClick={() => setCredentials(true)}>
          {t("credentialTransfer")}
        </Button>
      </Stack>
      {credentials && (
        <CredentialTransferDialog
          onClose={() => setCredentials(false)}
          inventory={
            inventory.data?.fields
              .filter(
                (f) =>
                  f.ownership.secret && f.ownership.source === "vault" && f.scope === "integration",
              )
              .map((f) => ({
                scope: "integration" as const,
                id: f.id,
                key: f.key,
              })) ?? []
          }
        />
      )}
    </Stack>
  );
}
