"use client";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { getAdminPlatformConfiguration, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useAccountAdmin } from "@/lib/admin/accountAdmin";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { HostCommand } from "../shared/HostCommand";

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
    <Box component="section" sx={{ pt: 2, borderTop: 1, borderColor: "divider" }}>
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
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,14rem),1fr))",
              gap: 1.5,
            }}
          >
            {fields.map(([key, variable]) => (
              <div key={key}>
                <Typography variant="body2" color="textSecondary">
                  {t(`fields.${key}.label`)} (<code>{variable}</code>)
                </Typography>
                <Typography>{query.data.values[key] ?? "—"}</Typography>
              </div>
            ))}
          </Box>
          <Box component="details">
            <Typography component="summary" variant="subtitle2" sx={{ cursor: "pointer", py: 1 }}>
              {t("change")}
            </Typography>
            <Stack sx={{ gap: 1 }}>
              <Alert severity="warning">{t("recovery")}</Alert>
              <Typography variant="body2">{t("host")}</Typography>
              <Typography variant="body2">{t("impact")}</Typography>
              <HostCommand command={renderCommand} />
              <HostCommand command={convergeCommand} />
            </Stack>
          </Box>
        </Stack>
      ) : (
        !query.isError && <Typography>{t("loading")}</Typography>
      )}
    </Box>
  );
}
