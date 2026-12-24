"use client";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import CircularProgress from "@mui/material/CircularProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import { standaloneInventoryEntrySchema } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { StandaloneOnHost } from "./ExtensionHostCommands";

/**
 * The integrations the operations agent records on this host, whatever owns
 * them: a standalone install, an extension, nothing, or a conflict. The view
 * only reads; installs and removals happen with the fixed host commands.
 */
export function StandaloneIntegrationsPanel() {
  const { apiUrl } = useActivityClient();
  return <LocalInstallations key={apiUrl} />;
}
function LocalInstallations() {
  const t = useTranslations("adminExtensions");
  const { client, apiUrl } = useActivityClient(),
    key = useMemo(() => ["admin", "standalone-integrations", apiUrl] as const, [apiUrl]);
  const inventory = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const data = sdk.unwrapAdminResponse(
        await sdk.listAdminStandaloneIntegrations({ client, signal, timeoutMs: 60000 }),
      );
      return data.entries.map((entry) => standaloneInventoryEntrySchema.parse(entry));
    },
  });
  return (
    <Stack spacing={2}>
      <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", gap: 1 }}>
        <Typography component="h2" variant="subtitle1">
          {t("localIntegrations")}
        </Typography>
        <Button onClick={() => void inventory.refetch()}>{t("refreshLocalInventory")}</Button>
      </Stack>
      <Typography variant="body2">{t("localIntegrationsIntro")}</Typography>
      <StandaloneOnHost />
      {inventory.isPending && <CircularProgress size={24} />}
      {inventory.error && <Alert severity="error">{t("localInventoryUnavailable")}</Alert>}
      {inventory.data?.length === 0 && (
        <Alert severity="info">{t("noLocalIntegrationsFound")}</Alert>
      )}
      {inventory.data?.map((entry) => (
        <Card key={entry.integrationId} variant="outlined">
          <CardContent>
            <Stack spacing={1}>
              <Typography sx={{ overflowWrap: "anywhere" }} variant="subtitle1">
                {entry.integrationId}
              </Typography>
              <Typography variant="body2">
                {t("versionAndOwnership", {
                  version: entry.version ?? t("unknownVersion"),
                  ownership: entry.ownership,
                })}
              </Typography>
              {entry.extensionId && (
                <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                  {t("ownedByExtension", { extensionId: entry.extensionId })}
                </Typography>
              )}
              <Typography variant="body2">
                {entry.provenance === null
                  ? t("sourceNotRecorded")
                  : t("sourceProvenance", { provenance: entry.provenance.replaceAll("-", "_") })}
              </Typography>
              {entry.contentDigest && (
                <Typography variant="caption" sx={{ overflowWrap: "anywhere" }}>
                  {t("contentDigest", { digest: entry.contentDigest })}
                </Typography>
              )}
              {entry.denialReason && <Alert severity="warning">{entry.denialReason}</Alert>}
              {entry.pendingTransactionId && (
                <Button component={Link} href="/admin/activity" sx={{ alignSelf: "flex-start" }}>
                  {t("inspectOriginalActivity")}
                </Button>
              )}
            </Stack>
          </CardContent>
        </Card>
      ))}
    </Stack>
  );
}
