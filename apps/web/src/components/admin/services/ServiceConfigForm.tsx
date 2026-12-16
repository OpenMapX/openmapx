"use client";

import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import type {
  AdminServiceResolvedConfig,
  ConfigurationOwnership,
} from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { CompactAlert } from "../shared/CompactAlert";
import { useConfigSourceLabel } from "../shared/configSourceLabel";
import { extractConfigFields } from "../shared/SchemaConfigForm";
import { coordinatorArg } from "./ServiceRuntime";

interface ServiceConfigFormProps {
  serviceId: string;
  schema: Record<string, unknown> | undefined;
  /** Resolved per-field values with their source (default, database, env and so on). */
  resolvedConfig: AdminServiceResolvedConfig;
  /** The `SERVICE_<ID>_` prefix of the host variables that set these fields. */
  envPrefix?: string;
  /** Per field: the host variable in effect and whether a workflow such as the Overpass grant sets it. */
  ownership?: Record<string, ConfigurationOwnership>;
}

/** The fields the Overpass grant sets on a service it is granted to. */
const OSM_GRANT_KEYS = ["OVERPASS_URL", "OVERPASS_URLS", "OPENMAPX_OSM_QUERY_ENGINE"];

const code = (chunks: ReactNode) => (
  <Box component="code" sx={{ fontFamily: "monospace", fontSize: "0.8rem", fontWeight: 600 }}>
    {chunks}
  </Box>
);

/**
 * A service's settings, read-only. Each field names the host variable that
 * sets it; the operator changes it in `infra/docker/.env` and applies it with
 * the host command. A value set on the host is not shown, and secrets live on
 * the Credentials tab.
 */
export function ServiceConfigForm({
  serviceId,
  schema,
  resolvedConfig,
  envPrefix,
  ownership,
}: ServiceConfigFormProps) {
  const t = useTranslations("adminServices");
  const shared = useTranslations("adminShared");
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
          coordinator: coordinatorArg(serviceId),
          code,
        })}
      </Typography>
      <Box component="dl" sx={{ m: 0, display: "grid", gap: 2 }}>
        {fields.map((field) => {
          const entry = resolvedConfig[field.key];
          const owner = ownership?.[field.key];
          const source = entry?.source ?? "default";
          const osmGrant =
            source === "env" &&
            owner?.reason === "managed_workflow" &&
            OSM_GRANT_KEYS.includes(field.key);
          // The API withholds a value set on the host; the manifest default is not it.
          const onHost = source === "env" && (entry?.value === null || entry?.value === undefined);
          const value = entry ? entry.value : field.default;
          const envVar = owner?.envVar ?? (envPrefix ? `${envPrefix}${field.key}` : undefined);
          const label = osmGrant ? "platform-service:overpass" : sourceLabel(source);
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
                  label={label}
                  size="small"
                  variant="outlined"
                  sx={{ fontFamily: "monospace", fontSize: "0.7rem" }}
                />
              </Stack>
              <Box component="dd" sx={{ m: 0, display: "grid", gap: 0.25 }}>
                <Typography
                  variant="body2"
                  sx={{
                    overflowWrap: "anywhere",
                    ...(onHost ? { color: "text.secondary", fontStyle: "italic" } : {}),
                  }}
                >
                  {onHost
                    ? t("configurationValueOnHost")
                    : value === undefined || value === null || value === ""
                      ? t("configurationValueUnset")
                      : typeof value === "object"
                        ? JSON.stringify(value)
                        : String(value)}
                </Typography>
                {osmGrant ? (
                  <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {shared("controlledByOsmGrant")}
                  </Typography>
                ) : (
                  envVar && (
                    <Typography
                      variant="caption"
                      sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
                    >
                      {code(envVar)}
                    </Typography>
                  )
                )}
                {field.description && !osmGrant && (
                  <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {field.description}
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
