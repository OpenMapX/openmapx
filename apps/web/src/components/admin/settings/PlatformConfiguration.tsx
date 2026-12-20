"use client";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { getAdminPlatformConfiguration, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccountAdmin } from "@/lib/admin/accountAdmin";
import { useActivityClient } from "@/lib/admin/activityQueries";

const renderCommand = "openmapx compose render";
const convergeCommand = "openmapx system converge";
const fields = [
  ["domain", "DOMAIN"],
  ["acmeEmail", "ACME_EMAIL"],
  ["defaultRegion", "OPENMAPX_REGION"],
] as const;
export function PlatformConfiguration() {
  const t = useTranslations("adminSettings.platform");
  const { actorId } = useAccountAdmin(),
    { client, apiUrl } = useActivityClient();
  const query = useQuery({
    queryKey: ["admin", "platform", apiUrl, actorId],
    enabled: !!actorId,
    retry: false,
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(await getAdminPlatformConfiguration({ client, signal })),
  });
  return (
    <Paper variant="outlined" sx={{ p: 2, maxWidth: 800 }}>
      <Typography component="h2" variant="subtitle1" sx={{ fontWeight: 650 }}>
        {t("title")}
      </Typography>
      {query.isError && (
        <Alert
          severity="error"
          action={<Button onClick={() => void query.refetch()}>{t("reload")}</Button>}
        >
          {t("unavailable")}
        </Alert>
      )}
      {query.data ? (
        <Stack sx={{ gap: 1.5, mt: 1, overflowWrap: "anywhere" }}>
          <Typography variant="body2">{t("host")}</Typography>
          {fields.map(([key, variable]) => (
            <div key={key}>
              <Typography variant="body2" color="textSecondary">
                {t(`fields.${key}.label`)} (<code>{variable}</code>)
              </Typography>
              <Typography>{query.data.values[key] ?? "—"}</Typography>
            </div>
          ))}
          <Alert severity="warning">{t("recovery")}</Alert>
          <code>
            {renderCommand}
            <br />
            {convergeCommand}
          </code>
        </Stack>
      ) : (
        !query.isError && <Typography>{t("loading")}</Typography>
      )}
    </Paper>
  );
}
