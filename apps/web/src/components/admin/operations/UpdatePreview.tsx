import Alert from "@mui/material/Alert";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import type { AdminOperationPreview } from "./adminOperationsApi";

export function UpdateHostActions({ builds, followUp }: { builds: string[]; followUp: string[] }) {
  const t = useTranslations("adminServices");
  if (!builds.length && !followUp.length) return null;
  function describe(action: string) {
    switch (action) {
      case "convert-overpass":
        return t("refreshOverpass");
      case "activate-valhalla":
        return t("refreshValhalla");
      case "verify-regional-search":
        return t("refreshSearch");
      case "verify-nominatim":
        return t("refreshNominatim");
      case "check-gtfs":
        return t("refreshGtfs");
      default:
        return t("refreshHostAction", { actionLabel: action });
    }
  }
  return (
    <Alert severity="info">
      {!!builds.length && <div>{t("refreshBuilds", { services: builds.join(", ") })}</div>}
      {followUp.map((action) => (
        <div key={action}>{describe(action)}</div>
      ))}
    </Alert>
  );
}

export function UpdatePreview({
  update,
  failFast,
}: {
  update: NonNullable<AdminOperationPreview["update"]>;
  failFast: boolean;
}) {
  const t = useTranslations("adminServices");
  return (
    <>
      {update.steps.length ? (
        <>
          <Typography variant="subtitle2" component="h3">
            {t("sourcePlan")}
          </Typography>
          <Stack component="ol" sx={{ gap: 0.5, pl: 2.5, my: 0 }}>
            {update.steps.map((step) => (
              <Typography component="li" key={step} variant="body2">
                {step === "osm"
                  ? t("refreshOsm", { region: update.region ?? "" })
                  : step === "transit"
                    ? t("refreshTransit", { countries: update.countries.join(", ") })
                    : t("refreshFonts")}
              </Typography>
            ))}
            {!!update.links.length && (
              <Typography component="li" variant="body2">
                {t("refreshLinks", {
                  sources: update.links.map((s) => (s === "osm" ? "OSM" : "tile-fonts")).join(", "),
                })}
              </Typography>
            )}
          </Stack>
          {update.steps.length > 1 && (
            <Typography variant="body2">
              {failFast ? t("operations.update.failFastLabel") : t("refreshContinue")}
            </Typography>
          )}
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("refreshUnknown")}
          </Typography>
        </>
      ) : (
        <Alert severity="info">{t("refreshEmpty")}</Alert>
      )}
      <Stack sx={{ overflowWrap: "anywhere" }}>
        {!!update.enabled.length && (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("refreshEnabled", { services: update.enabled.join(", ") })}
          </Typography>
        )}
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("refreshRevision", { revision: update.revisionId })}
        </Typography>
      </Stack>
    </>
  );
}
