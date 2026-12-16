"use client";

import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type { AdminServiceResolvedConfig } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { CompactAlert } from "../shared/CompactAlert";
import { useConfigSourceLabel } from "../shared/configSourceLabel";
import { extractConfigFields } from "../shared/SchemaConfigForm";

interface ServiceConfigFormProps {
  serviceId: string;
  schema: Record<string, unknown> | undefined;
  /** Resolved per-field values with their source (default, database, env and so on). */
  resolvedConfig: AdminServiceResolvedConfig;
  /** The `SERVICE_<ID>_` prefix of the host variables that set these fields. */
  envPrefix?: string;
}

const code = (chunks: ReactNode) => (
  <Box component="code" sx={{ fontFamily: "monospace", fontSize: "0.8rem", fontWeight: 600 }}>
    {chunks}
  </Box>
);

/**
 * A service's settings, read-only. Each field names the host variable that
 * sets it; the operator changes it in `infra/docker/.env` and applies it with
 * the host command. Secrets are never shown; they live on the Credentials tab.
 */
export function ServiceConfigForm({
  serviceId,
  schema,
  resolvedConfig,
  envPrefix,
}: ServiceConfigFormProps) {
  const t = useTranslations("adminServices");
  const sourceLabel = useConfigSourceLabel();
  const fields = extractConfigFields(schema);
  if (fields.length === 0)
    return (
      <CompactAlert severity="info" variant="outlined">
        {t("noEditableConfigurationFieldsDeclared")}
      </CompactAlert>
    );
  return (
    <Stack sx={{ gap: 2 }}>
      <Typography variant="body2" sx={{ color: "text.secondary" }}>
        {t.rich("configurationHostOnly", {
          file: "infra/docker/.env",
          serviceId,
          code,
        })}
      </Typography>
      <Box component="dl" sx={{ m: 0, display: "grid", gap: 2 }}>
        {fields.map((field) => {
          const entry = resolvedConfig[field.key];
          const value = entry?.value ?? field.default;
          return (
            <Box key={field.key}>
              <Stack
                component="dt"
                direction="row"
                sx={{ alignItems: "center", gap: 1, flexWrap: "wrap" }}
              >
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {field.title}
                </Typography>
                <Chip
                  label={sourceLabel(entry?.source ?? "default")}
                  size="small"
                  variant="outlined"
                  sx={{ fontFamily: "monospace", fontSize: "0.7rem" }}
                />
              </Stack>
              <Box component="dd" sx={{ m: 0 }}>
                <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                  {value === undefined || value === null || value === ""
                    ? t("configurationValueUnset")
                    : typeof value === "object"
                      ? JSON.stringify(value)
                      : String(value)}
                </Typography>
                {envPrefix && (
                  <Typography
                    variant="caption"
                    sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
                  >
                    {code(`${envPrefix}${field.key}`)}
                  </Typography>
                )}
              </Box>
            </Box>
          );
        })}
      </Box>
    </Stack>
  );
}
