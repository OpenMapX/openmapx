import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemText from "@mui/material/ListItemText";
import Typography from "@mui/material/Typography";
import { useOsmContributionCapabilities } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { AccountSectionTitle } from "@/components/auth/accountSettings/shared";
import type { useAccountCredentials } from "@/components/auth/useAccountCredentials";
import {
  isOffered,
  isPermitted,
  linkScopesFor,
  type OsmContributionIntent,
} from "@/components/panels/place/contributions/OsmContributionGate";

const PERMISSIONS: {
  intent: OsmContributionIntent;
  label: "permissionNotes" | "permissionEdits";
}[] = [
  { intent: "note", label: "permissionNotes" },
  { intent: "edit", label: "permissionEdits" },
];

/**
 * What the connected OpenStreetMap account lets OpenMapX write, each asked for on
 * its own. The app sends people here from a place without saying which one they need.
 */
export function OsmPermissions({
  credentials,
}: {
  credentials: ReturnType<typeof useAccountCredentials>;
}) {
  const t = useTranslations("osmContributions");
  const connected = credentials.linkedAccounts.some(
    ({ providerId }) => providerId === "openstreetmap",
  );
  const {
    data: capabilities,
    isPending,
    isFetching,
    isError,
    refetch,
  } = useOsmContributionCapabilities(connected);
  if (!connected) return null;
  if (isPending) return <CircularProgress size={20} />;
  if (isError) {
    return (
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t("gateUnavailableBody")}
      </Typography>
    );
  }
  const offered = PERMISSIONS.filter(({ intent }) => isOffered(intent, capabilities));
  if (offered.length === 0) return null;

  const allow = async (intent: OsmContributionIntent) => {
    // The new token replaces the old one, so it has to name what is allowed by now.
    const { data: granted, isError: unread } = await refetch();
    if (unread || !granted) return;
    if (!isOffered(intent, granted) || isPermitted(intent, granted)) return;
    await credentials.linkProvider(
      "openstreetmap",
      "OpenStreetMap",
      linkScopesFor(intent, granted),
    );
  };

  return (
    <Box sx={{ mt: 2 }}>
      <AccountSectionTitle>OpenStreetMap</AccountSectionTitle>
      <List dense disablePadding>
        {offered.map(({ intent, label }) => {
          const given = isPermitted(intent, capabilities);
          return (
            <ListItem key={intent}>
              <ListItemText
                primary={t(label)}
                secondary={given ? t("permissionGiven") : t("permissionMissing")}
              />
              {!given && (
                <Button
                  size="small"
                  aria-label={`${t("permissionAllow")}: ${t(label)}`}
                  disabled={credentials.providersBusy || isFetching}
                  onClick={() => void allow(intent)}
                >
                  {t("permissionAllow")}
                </Button>
              )}
            </ListItem>
          );
        })}
      </List>
    </Box>
  );
}
