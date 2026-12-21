"use client";

import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import DeleteIcon from "@mui/icons-material/Delete";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import KeyIcon from "@mui/icons-material/Key";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { hasVaultCredential, useIntegrationAdmin } from "@/lib/admin/integrationAdmin";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { useAdminToast } from "../shared/AdminToast";
import { useConfigSourceLabel } from "../shared/configSourceLabel";
import { ConfigSchemaForm } from "./ConfigSchemaForm";
import { CredentialSetupGuide } from "./CredentialSetupGuide";
import { isSwitchedOn } from "./IntegrationStatusDot";
import { LoadStateChip } from "./LoadStateChip";
import { SetCredentialDialog } from "./SetCredentialDialog";

type CredentialStatus = import("@openmapx/core/api-contracts").AdminIntegrationCredential;
type IntegrationListEntry = import("@openmapx/core/api-contracts").AdminIntegrationSummary;
type IntegrationDetail = import("@openmapx/core/api-contracts").AdminIntegrationDetail;
type EnvVarEntry = import("@openmapx/core/api-contracts").AdminIntegrationEnvVar;
type EnvVarIntegration =
  import("@openmapx/core/api-contracts").AdminIntegrationEnvVars["integrations"][number];

export function BulkConfigure() {
  const t = useTranslations("adminIntegrations");
  const admin = useIntegrationAdmin();

  const integrationsQuery = useQuery(admin.queries.list());
  const envVarsQuery = useQuery(admin.queries.envVars());

  // The env-vars endpoint already filters out integrations whose configSchema
  // exposes nothing beyond the `enabled` toggle (no real fields, no
  // credentials). Use the same set on the integrations panel so we don't
  // render rows that just say "No editable configuration fields…" and waste
  // vertical space.
  const configurableIds = useMemo(
    () => new Set((envVarsQuery.data?.integrations ?? []).map((i) => i.id)),
    [envVarsQuery.data],
  );

  const sortedIntegrations = useMemo(() => {
    const list = integrationsQuery.data ?? [];
    // Until the env-vars query lands, fall back to showing everything so the
    // page isn't blank — the filter applies once both queries resolve.
    const filtered =
      configurableIds.size > 0 ? list.filter((i) => configurableIds.has(i.id)) : list;
    // Unconfigured first, then by name — surfaces what needs attention.
    return [...filtered].sort((a, b) => {
      if (a.configured !== b.configured) return a.configured ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  }, [integrationsQuery.data, configurableIds]);

  const unconfiguredCount = sortedIntegrations.filter((i) => !i.configured).length;

  return (
    <Stack
      sx={{
        gap: 2,
      }}
    >
      <AdminPageHeader
        title={t("bulkConfigureIntegrations")}
        subtitle={t("reviewEditableConfigurationAndCredentials")}
        backHref="/admin/integrations"
        backLabel={t("backToIntegrations")}
        actions={
          <>
            <Chip
              label={t("totalCount", { count: sortedIntegrations.length })}
              variant="outlined"
            />
            {unconfiguredCount > 0 && (
              <Chip
                label={t("unconfiguredCount", { count: unconfiguredCount })}
                color="warning"
                variant="outlined"
              />
            )}
          </>
        }
      />
      <Typography
        variant="body2"
        sx={{
          color: "text.secondary",
        }}
      >
        {t.rich("bulkConfigureIntro", {
          file: "infra/docker/.env",
          code: (chunks) => <code>{chunks}</code>,
        })}
      </Typography>
      {integrationsQuery.isLoading && <Skeleton variant="rounded" height={200} />}
      {integrationsQuery.isError && (
        <Alert severity="error" variant="outlined">
          {t("integrationsLoadFailed")}
        </Alert>
      )}
      {sortedIntegrations.map((entry) => (
        <IntegrationAccordion key={entry.id} entry={entry} />
      ))}
      <Accordion variant="outlined">
        <AccordionSummary expandIcon={<ExpandMoreIcon />}>
          {t("environmentVariables")}
        </AccordionSummary>
        <AccordionDetails>
          <EnvVarReferenceSection
            loading={envVarsQuery.isLoading}
            error={envVarsQuery.isError}
            integrations={envVarsQuery.data?.integrations ?? []}
          />
        </AccordionDetails>
      </Accordion>
    </Stack>
  );
}

function IntegrationAccordion({ entry }: { entry: IntegrationListEntry }) {
  const t = useTranslations("adminIntegrations");
  const admin = useIntegrationAdmin();
  const [open, setOpen] = useState(false);

  const detailQuery = useQuery({ ...admin.queries.detail(entry.id), enabled: open });

  return (
    <Accordion
      expanded={open}
      onChange={(_, v) => setOpen(v)}
      disableGutters
      // Disable the Collapse animation. The body lazy-loads on expand, so
      // MUI measures `scrollHeight` (= the Skeleton's height) when the
      // animation starts and the accordion settles to that, then jumps to
      // the real content height once the query resolves. Snapping open is
      // cleaner than animate-then-jump.
      slotProps={{ transition: { timeout: 0 } }}
      sx={{
        "&.MuiAccordion-rounded": {
          borderRadius: 1,
          "&:first-of-type, &:last-of-type": { borderRadius: 1 },
        },
      }}
      variant="outlined"
    >
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Stack
          direction="row"
          sx={{
            alignItems: "center",
            gap: 1.5,
            flexWrap: "wrap",
            flex: 1,
          }}
        >
          <Typography
            sx={{
              fontWeight: 600,
            }}
          >
            {entry.name}
          </Typography>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
              fontFamily: "monospace",
            }}
          >
            {entry.id}
          </Typography>
          {!entry.configured && (
            <Chip label={t("unconfiguredChip")} size="small" color="warning" variant="outlined" />
          )}
          <LoadStateChip integration={entry} />
          {entry.loadState !== "disabled" && !isSwitchedOn(entry.status) && (
            <Chip label={t("disabledChip")} size="small" color="default" variant="outlined" />
          )}
        </Stack>
      </AccordionSummary>
      <AccordionDetails>
        {/* No loading skeleton — the lazy-load is short enough that the
            shimmer is more distracting than waiting briefly on an empty
            panel. Errors and resolved data render normally. */}
        {detailQuery.isError && (
          <Alert severity="error" variant="outlined">
            {t("failedToLoadConfigurationFor", { id: entry.id })}
          </Alert>
        )}
        {detailQuery.data && <IntegrationPanel data={detailQuery.data} />}
      </AccordionDetails>
    </Accordion>
  );
}

function hasEditableConfigFields(schema: Record<string, unknown> | undefined): boolean {
  if (!schema) return false;
  const props = (schema.properties ?? schema) as Record<string, { "x-openmapx-secret"?: boolean }>;
  return Object.entries(props).some(([key, def]) => {
    if (key === "type" || key === "properties") return false;
    if (key === "enabled") return false;
    if (def?.["x-openmapx-secret"]) return false;
    return true;
  });
}

function IntegrationPanel({ data }: { data: IntegrationDetail }) {
  const t = useTranslations("adminIntegrations");
  const secretCredentials = data.credentialStatus;
  // Only render the Configuration block if ConfigSchemaForm would actually
  // produce inputs. Otherwise it falls back to a "No editable configuration
  // fields…" info alert which is just noise next to a Credentials table.
  const showConfig = hasEditableConfigFields(data.manifest.configSchema);

  if (!showConfig && data.credentialStatus.length === 0) {
    return (
      <Alert severity="info" variant="outlined">
        {t("thisIntegrationHasNoConfigurable")}
      </Alert>
    );
  }

  return (
    <Stack
      sx={{
        gap: 2.5,
      }}
    >
      {showConfig && (
        <Box>
          <Typography
            variant="subtitle2"
            gutterBottom
            sx={{
              color: "text.secondary",
            }}
          >
            {t("configuration")}
          </Typography>
          <ConfigSchemaForm
            integrationId={data.id}
            schema={data.manifest.configSchema}
            resolvedConfig={data.resolvedConfig}
            ownership={data.ownership}
          />
        </Box>
      )}
      {secretCredentials.length > 0 && (
        <Box>
          {showConfig && <Divider sx={{ my: 1 }} />}
          <Typography
            variant="subtitle2"
            gutterBottom
            sx={{
              color: "text.secondary",
            }}
          >
            {t("credentials")}
          </Typography>
          <CredentialsTable
            integrationId={data.id}
            configurationRevision={data.configurationRevision}
            secretsConfigured={data.secretsConfigured}
            credentials={secretCredentials}
          />
        </Box>
      )}
    </Stack>
  );
}

function CredentialsTable({
  integrationId,
  secretsConfigured,
  configurationRevision,
  credentials,
}: {
  integrationId: string;
  secretsConfigured: boolean;
  configurationRevision?: string;
  credentials: CredentialStatus[];
}) {
  const t = useTranslations("adminIntegrations");
  const sourceLabel = useConfigSourceLabel();
  const format = useAdminFormat();
  const admin = useIntegrationAdmin();
  const showToast = useAdminToast();
  const [dialogField, setDialogField] = useState<CredentialStatus | null>(null);

  const owner = useAdminMutationOwner(admin.client, integrationId);
  const deleteMutation = useMutation({
    mutationKey: ["integration-credential-delete", admin.apiUrl, integrationId],
    retry: false,
    mutationFn: async (key: string) => {
      try {
        const applied = await admin.deleteCredential(
          integrationId,
          key,
          configurationRevision ?? "",
        );
        void admin.refresh();
        if (owner.active)
          showToast(
            applied.runtime === "applied"
              ? t("credentialDeletedAndActive")
              : t("credentialRemovalSavedProviderActivation"),
            applied.runtime === "applied" ? "success" : "info",
          );
      } catch (err) {
        if (owner.active) showToast(adminErrorText(err, t("deleteFailed")), "error");
        throw err;
      }
    },
  });

  return (
    <>
      {!secretsConfigured && (
        <Alert severity="warning" variant="outlined" sx={{ mb: 1 }}>
          {t.rich("vaultNotConfiguredEnvFallback", {
            variable: "OPENMAPX_SECRETS_KEY_FILE",
            command: "openmapx compose render",
            code: (chunks) => <code>{chunks}</code>,
          })}
        </Alert>
      )}
      <TableContainer>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>{t("credential")}</TableCell>
              <TableCell>{t("source")}</TableCell>
              <TableCell align="right">{t("action")}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {credentials.map((cred) => (
              <TableRow key={cred.key}>
                <TableCell>
                  <Stack
                    direction="row"
                    sx={{
                      alignItems: "center",
                      gap: 0.75,
                    }}
                  >
                    <KeyIcon fontSize="small" sx={{ color: "text.secondary" }} />
                    <Typography
                      variant="body2"
                      sx={{
                        fontWeight: 600,
                      }}
                    >
                      {cred.title}
                    </Typography>
                  </Stack>
                  {cred.description && (
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                        pl: 2.5,
                      }}
                    >
                      {cred.description}
                    </Typography>
                  )}
                  {cred.setup && (
                    <Box sx={{ pl: 2.5 }}>
                      <CredentialSetupGuide setup={cred.setup} />
                    </Box>
                  )}
                </TableCell>
                <TableCell>
                  <Chip
                    label={sourceLabel(cred.source)}
                    size="small"
                    color={
                      cred.source === "missing"
                        ? "error"
                        : cred.source === "env"
                          ? "success"
                          : "info"
                    }
                    variant="outlined"
                    sx={{ fontSize: "0.7rem" }}
                  />
                  {cred.updatedAt && (
                    <Typography variant="caption" sx={{ display: "block" }}>
                      {cred.updatedBy
                        ? t("vaultUpdatedBy", {
                            updatedAt: format.date(cred.updatedAt),
                            updatedBy: cred.updatedBy,
                          })
                        : t("vaultUpdated", {
                            updatedAt: format.date(cred.updatedAt),
                          })}
                    </Typography>
                  )}
                </TableCell>
                <TableCell align="right">
                  <Stack
                    direction="row"
                    sx={{
                      justifyContent: "flex-end",
                      gap: 0.5,
                    }}
                  >
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => setDialogField(cred)}
                      disabled={
                        !secretsConfigured ||
                        !configurationRevision ||
                        cred.ownership?.writable === false ||
                        ["env", "config.json"].includes(cred.source)
                      }
                    >
                      {hasVaultCredential(cred) ? t("rotate") : t("set")}
                    </Button>
                    {hasVaultCredential(cred) && (
                      <Tooltip title={t("deleteFromVault")}>
                        <IconButton
                          size="small"
                          color="error"
                          onClick={() => deleteMutation.mutate(cred.key)}
                          disabled={
                            deleteMutation.isPending ||
                            !configurationRevision ||
                            cred.ownership?.writable === false ||
                            ["env", "config.json"].includes(cred.source)
                          }
                        >
                          <DeleteIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    )}
                  </Stack>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {dialogField && (
        <SetCredentialDialog
          open={true}
          onClose={() => setDialogField(null)}
          integrationId={integrationId}
          credentialKey={dialogField.key}
          expectedRevision={configurationRevision}
          title={dialogField.title}
          description={dialogField.description}
          setup={dialogField.setup}
        />
      )}
    </>
  );
}

function EnvVarReferenceSection({
  loading,
  error,
  integrations,
}: {
  loading: boolean;
  error: boolean;
  integrations: EnvVarIntegration[];
}) {
  const t = useTranslations("adminIntegrations");
  const showToast = useAdminToast();

  const allBlock = useMemo(() => buildEnvBlock(integrations, () => true), [integrations]);
  const configBlock = useMemo(() => buildEnvBlock(integrations, (v) => !v.secret), [integrations]);
  const credentialBlock = useMemo(
    () => buildEnvBlock(integrations, (v) => v.secret),
    [integrations],
  );
  const hasConfigVars = configBlock.length > 0;
  const hasCredentialVars = credentialBlock.length > 0;

  async function copy(text: string, label: string) {
    if (!text) {
      showToast(t("nothingToCopyLabel", { label }), "error");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast(t("copiedLabel", { label }));
    } catch {
      showToast(t("copyFailedSelectAndCopy"), "error");
    }
  }

  async function copyOne(line: string) {
    try {
      await navigator.clipboard.writeText(line);
      showToast(t("copied"));
    } catch {
      showToast(t("copyFailed"), "error");
    }
  }

  return (
    <Paper variant="outlined" sx={{ p: 3 }}>
      <Stack
        direction="row"
        sx={{
          alignItems: "center",
          gap: 1,
          mb: 1,
          flexWrap: "wrap",
        }}
      >
        <Box
          sx={{
            flex: 1,
          }}
        />
        <Button
          size="small"
          variant="outlined"
          startIcon={<ContentCopyIcon />}
          onClick={() => copy(configBlock, t("configEnvVars"))}
          disabled={loading || error || !hasConfigVars}
        >
          {t("copyConfig")}
        </Button>
        <Button
          size="small"
          variant="outlined"
          startIcon={<ContentCopyIcon />}
          onClick={() => copy(credentialBlock, t("credentialEnvVars"))}
          disabled={loading || error || !hasCredentialVars}
        >
          {t("copyCredentials")}
        </Button>
        <Button
          size="small"
          variant="outlined"
          startIcon={<ContentCopyIcon />}
          onClick={() => copy(allBlock, t("envVarCatalogue"))}
          disabled={loading || error || integrations.length === 0}
        >
          {t("copyAll")}
        </Button>
      </Stack>
      <Typography
        variant="body2"
        gutterBottom
        sx={{
          color: "text.secondary",
        }}
      >
        {t.rich("envVarCatalogueIntro", {
          pattern: "INTEGRATION_<ID>_<KEY>",
          file: "infra/docker/.env",
          code: (chunks) => <code>{chunks}</code>,
        })}
      </Typography>
      {loading && <Skeleton variant="rounded" height={200} sx={{ mt: 1 }} />}
      {error && (
        <Alert severity="error" variant="outlined" sx={{ mt: 1 }}>
          {t("failedToLoadEnvVar")}
        </Alert>
      )}
      {!loading && !error && (
        <Stack
          sx={{
            gap: 2,
            mt: 2,
          }}
        >
          {integrations.map((entry) => (
            <Box key={entry.id}>
              <Stack
                direction="row"
                sx={{
                  alignItems: "center",
                  gap: 1,
                  mb: 0.5,
                }}
              >
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 600,
                  }}
                >
                  {entry.name}
                </Typography>
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                    fontFamily: "monospace",
                  }}
                >
                  {entry.id}
                </Typography>
                {!entry.enabled && (
                  <Chip label={t("disabledChip")} size="small" variant="outlined" />
                )}
              </Stack>
              <Stack
                component="pre"
                sx={{
                  m: 0,
                  p: 1.25,
                  fontFamily: "monospace",
                  fontSize: "0.8rem",
                  bgcolor: "action.hover",
                  borderRadius: 1,
                  overflowX: "auto",
                }}
              >
                {entry.envVars.map((v) => {
                  const line = formatEnvLine(v);
                  return (
                    <Box
                      key={v.key}
                      component="span"
                      sx={{
                        display: "flex",
                        alignItems: "center",
                        gap: 1,
                        py: 0.25,
                        color: v.present ? "success.main" : "text.primary",
                      }}
                    >
                      <Box component="span" sx={{ flex: 1, whiteSpace: "pre" }}>
                        {line}
                      </Box>
                      {v.present && (
                        <Chip
                          label={t("setChip")}
                          size="small"
                          color="success"
                          variant="outlined"
                        />
                      )}
                      <Tooltip title={t("copyLine")}>
                        <IconButton size="small" onClick={() => copyOne(line)}>
                          <ContentCopyIcon fontSize="inherit" />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  );
                })}
              </Stack>
            </Box>
          ))}
        </Stack>
      )}
    </Paper>
  );
}

function formatEnvLine(v: EnvVarEntry): string {
  // Show non-secret defaults as a hint after the equals sign so the operator
  // knows what value the integration falls back to. Secrets get an empty
  // value; the operator pastes the real one.
  if (v.secret) return `# ${v.title}\n${v.name}=`;
  const hasDefault =
    v.defaultValue !== undefined && v.defaultValue !== null && v.defaultValue !== "";
  const trailing = hasDefault ? `   # default: ${formatDefault(v.defaultValue)}` : "";
  return `# ${v.title}\n${v.name}=${trailing}`;
}

function formatDefault(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function buildEnvBlock(
  integrations: EnvVarIntegration[],
  filter: (v: EnvVarEntry) => boolean,
): string {
  const sections: string[] = [];
  for (const entry of integrations) {
    const filtered = entry.envVars.filter(filter);
    // Skip integrations whose envVars all got filtered out so the block
    // doesn't end up with orphan section headers when copying just config
    // or just credentials.
    if (filtered.length === 0) continue;
    sections.push(`# ─── ${entry.name} (${entry.id}) ───`);
    for (const v of filtered) {
      sections.push(formatEnvLine(v));
    }
    sections.push("");
  }
  return sections.join("\n").trimEnd();
}
