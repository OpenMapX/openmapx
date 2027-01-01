import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Button from "@mui/material/Button";
import Link from "@mui/material/Link";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { ConditionsAdministration } from "@openmapx/core/api-contracts";
import NextLink from "next/link";
import { useTranslations } from "next-intl";

const GUIDE = "https://docs.openmapx.org/guides/openconditions/";

/** Says why nothing can be administered here, and where it can be or what would change it. */
export function ConditionsUnavailable({
  administration,
}: {
  administration: ConditionsAdministration;
}) {
  const t = useTranslations("adminConditions");
  const { state, remoteEndpoint, version, serviceId } = administration;
  const installs = state === "not_installed" || state === "disabled" || state === "unsupported";
  return (
    <Alert severity={state === "not_provisioned" ? "warning" : "info"}>
      <AlertTitle>{t("unavailable.title", { state })}</AlertTitle>
      <Stack sx={{ gap: 1, alignItems: "flex-start" }}>
        <Typography variant="body2">
          {t("unavailable.why", {
            state,
            endpoint: remoteEndpoint ?? "",
            version: version ?? "",
          })}
        </Typography>
        <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", alignItems: "center" }}>
          {installs && (
            <Button
              size="small"
              color="inherit"
              variant="outlined"
              component={NextLink}
              href="/admin/extensions"
            >
              {t("unavailable.extensions")}
            </Button>
          )}
          {(state === "service_off" || state === "not_provisioned") && (
            <Button
              size="small"
              color="inherit"
              variant="outlined"
              component={NextLink}
              href={`/admin/system/services/${encodeURIComponent(serviceId)}`}
            >
              {t("unavailable.service")}
            </Button>
          )}
          <Link href={GUIDE} target="_blank" rel="noopener noreferrer" variant="body2">
            {t("unavailable.guide")}
          </Link>
        </Stack>
      </Stack>
    </Alert>
  );
}
