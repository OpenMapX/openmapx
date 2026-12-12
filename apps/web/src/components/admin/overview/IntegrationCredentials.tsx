import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ListItemButton from "@mui/material/ListItemButton";
import Typography from "@mui/material/Typography";
import type { AdminCredentials } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { CompactAlert } from "../shared/CompactAlert";

const COLLAPSED_COUNT = 3;

export function IntegrationCredentials({ credentials, secretsConfigured }: AdminCredentials) {
  const t = useTranslations("adminOverview");
  const tShared = useTranslations("adminShared");
  const tCommon = useTranslations("common");
  const [expanded, setExpanded] = useState(false);
  const missing = credentials.filter((entry) => entry.missingCredentials > 0);
  const total = missing.reduce((sum, entry) => sum + entry.missingCredentials, 0);
  const hidden = missing.length - COLLAPSED_COUNT;

  return (
    <>
      {!secretsConfigured && (
        <CompactAlert severity="warning" sx={{ m: 1.5, overflowWrap: "anywhere" }}>
          {t.rich("credentialsVaultNotConfigured", {
            variable: "OPENMAPX_SECRETS_KEY_FILE",
            command: "openmapx compose render",
            code: (chunks) => <code>{chunks}</code>,
          })}
        </CompactAlert>
      )}
      <Typography variant="body2" sx={{ px: 1.5, py: 1, color: "text.secondary" }}>
        {credentials.length === 0
          ? t("noCredentials")
          : missing.length === 0
            ? t("noMissingIntegrationCredentialsDetected", { count: credentials.length })
            : t("credentialSummary", {
                count: credentials.length,
                missing: total,
                affected: missing.length,
              })}
      </Typography>
      {missing.length > 0 && (
        <Box component="ul" sx={{ m: 0, p: 0, listStyle: "none" }}>
          {(expanded ? missing : missing.slice(0, COLLAPSED_COUNT)).map((entry) => (
            <Box
              component="li"
              key={entry.integrationId}
              sx={{ borderTop: "1px solid", borderColor: "divider" }}
            >
              <ListItemButton
                component={Link}
                href={`/admin/integrations/${encodeURIComponent(entry.integrationId)}?tab=credentials`}
                sx={{ gap: 1, px: 1.5, py: 1.25 }}
              >
                <WarningAmberIcon color="warning" fontSize="small" />
                <Typography variant="body2" sx={{ flex: 1, overflowWrap: "anywhere" }}>
                  {t("missingCredentials", {
                    name: entry.name,
                    missingCredentials: entry.missingCredentials,
                  })}
                </Typography>
                <ChevronRightIcon color="action" fontSize="small" />
              </ListItemButton>
            </Box>
          ))}
        </Box>
      )}
      {hidden > 0 && (
        <Button onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? tCommon("showLess") : tShared("showMore", { count: hidden })}
        </Button>
      )}
    </>
  );
}
