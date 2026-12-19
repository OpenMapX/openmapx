"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import CircularProgress from "@mui/material/CircularProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useServiceCredentials } from "@/hooks/useServices";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminTranslations } from "@/lib/admin/adminTranslator";
import { CredentialSetupGuide } from "../integrations/CredentialSetupGuide";
import { ExtensionManagedNote, isExtensionManaged } from "../shared/ExtensionManaged";

export function ServiceCredentials({ serviceId }: { serviceId: string }) {
  const { apiUrl } = useActivityClient();
  return <ServiceCredentialsView key={JSON.stringify([apiUrl, serviceId])} serviceId={serviceId} />;
}

function ServiceCredentialsView({ serviceId }: { serviceId: string }) {
  const t = useAdminTranslations("adminServices");
  const query = useServiceCredentials(serviceId);
  if (query.isLoading) {
    return (
      <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
        <CircularProgress />
      </Box>
    );
  }
  if (query.isError || !query.data) {
    return (
      <Alert severity="error" variant="outlined">
        {t("failedToLoadCredentials")}
      </Alert>
    );
  }

  const { credentials } = query.data;

  if (credentials.length === 0) {
    return (
      <Alert severity="info" variant="outlined">
        {t("thisServiceDeclaresNoCredentials")}
      </Alert>
    );
  }

  const targets =
    serviceId === "dawarich-app" || serviceId === "dawarich-sidekiq"
      ? "dawarich-app dawarich-sidekiq"
      : serviceId;
  return (
    <Stack spacing={2} sx={{ overflowWrap: "anywhere" }}>
      {credentials.some((cred) => !isExtensionManaged(undefined, cred.ownership)) && (
        <Alert severity="info" variant="outlined">
          {t.rich("credentialsOnHost", {
            serviceId: targets,
            code: (chunks) => <code>{chunks}</code>,
          })}
        </Alert>
      )}
      {credentials.map((cred) => (
        <Card key={cred.key} variant="outlined">
          <CardContent>
            <Typography variant="subtitle2">{cred.title}</Typography>
            {cred.description && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {cred.description}
              </Typography>
            )}
            {isExtensionManaged(undefined, cred.ownership) ? (
              <ExtensionManagedNote variant="body2" />
            ) : (
              <Typography component="code" variant="body2" sx={{ fontFamily: "monospace" }}>
                {cred.envVar}
              </Typography>
            )}
            {cred.setup && <CredentialSetupGuide setup={cred.setup} />}
          </CardContent>
        </Card>
      ))}
    </Stack>
  );
}
