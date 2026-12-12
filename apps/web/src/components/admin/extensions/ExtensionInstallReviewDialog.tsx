"use client";

import ReportProblemIcon from "@mui/icons-material/ReportProblem";
import SecurityIcon from "@mui/icons-material/Security";
import TuneIcon from "@mui/icons-material/Tune";
import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import type {
  AdminExtensionInstallPreview,
  AdminExtensionSecurityRating,
} from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useStoredTranslation } from "@/lib/admin/useStoredTranslation";
import { JobRecoveryRetry, type PendingRecovery } from "../activity/JobRecoveryRetry";
import { ExtensionSettingsForm, missingRequiredSettings } from "./ExtensionSettingsForm";
import type { ExtensionRefusal } from "./extensionRefusal";

type Preview = AdminExtensionInstallPreview;
type Grant = Preview["services"][number]["grants"][number];
type HostPort = Preview["services"][number]["hostPorts"][number];
type Translate = ReturnType<typeof useTranslations<"adminExtensions">>;

function ratingColor(score: number): "success" | "warning" | "error" {
  if (score >= 6) return "success";
  if (score >= 4) return "warning";
  return "error";
}

type StoredTranslator = ReturnType<typeof useStoredTranslation>;

function ratingLabels(rating: AdminExtensionSecurityRating, translate: StoredTranslator) {
  return rating.factors.map((fallback, index) => {
    const factor = rating.factorDetails?.[index];
    if (!factor) return fallback;
    const label = translate(`adminExtensions.ratingLabels.${factor.code}`, factor.params);
    if (!label) return fallback;
    const delta = factor.delta > 0 ? `+${factor.delta}` : `−${Math.abs(factor.delta)}`;
    return `${label} (${delta})`;
  });
}

function warningLabels(preview: Preview, translate: StoredTranslator) {
  return preview.warnings.map((fallback, index) => {
    const warning = preview.warningDetails?.[index];
    if (!warning) return fallback;
    return translate(`adminExtensions.reviewWarnings.${warning.code}`, warning.params) || fallback;
  });
}

/** The rating; its factors also open from the keyboard and by a long press. */
export function SecurityChip({ rating }: { rating: AdminExtensionSecurityRating }) {
  const translate = useStoredTranslation();
  const t = useTranslations("adminExtensions");
  return (
    <Tooltip
      title={ratingLabels(rating, translate).join(" · ") || t("noSpecialPrivileges")}
      describeChild
    >
      <Chip
        size="small"
        icon={<SecurityIcon />}
        label={t("securityScore", { score: rating.score })}
        color={ratingColor(rating.score)}
        variant="outlined"
        tabIndex={0}
      />
    </Tooltip>
  );
}

function integrationCode(t: Translate, integration: { backend: boolean; web: boolean }) {
  if (integration.backend)
    return integration.web ? t("integrationCodeBoth") : t("integrationCodeServer");
  return integration.web ? t("integrationCodeBrowser") : null;
}

/** Each integration with the first characters of its archive's digest, as a service shows its image. */
function IntegrationList({ integrations }: { integrations: Preview["integrations"] }) {
  const t = useTranslations("adminExtensions");
  const headingId = useId();
  if (integrations.length === 0) return null;
  return (
    <Box>
      <Typography id={headingId} variant="subtitle2" component="h3">
        {t("integrationsHeading")}
      </Typography>
      <Box component="ul" aria-labelledby={headingId} sx={{ my: 0.5, pl: 2.5 }}>
        {integrations.map((integration) => {
          const code = integrationCode(t, integration);
          return (
            <Typography
              component="li"
              variant="body2"
              key={integration.id}
              sx={{ overflowWrap: "anywhere" }}
            >
              {[integration.id, integration.sha256.slice(0, 12), ...(code ? [code] : [])].join(
                " · ",
              )}
            </Typography>
          );
        })}
      </Box>
    </Box>
  );
}

function effectivePortLabel(port: HostPort) {
  const host = port.bindAddress.includes(":") ? `[${port.bindAddress}]` : port.bindAddress;
  return `${host}:${port.host} → container ${port.container}/${port.protocol}`;
}

/** A grant from its identifier alone, as an update's changes list them. */
function grantFromId(id: string): Pick<Grant, "id" | "kind" | "subject"> {
  const separator = id.indexOf(":");
  if (separator < 0) return { id, kind: id };
  const kind = id.slice(0, separator);
  const rest = id.slice(separator + 1);
  if (kind === "host-path") return { id, kind, subject: rest.replace(/:(ro|rw)$/, "") };
  return { id, kind, subject: rest };
}

function grantText(t: Translate, grant: Pick<Grant, "id" | "kind" | "subject">): string {
  const subject = grant.subject ?? "";
  switch (grant.kind) {
    case "host-path":
      return grant.id.endsWith(":rw")
        ? t("grantHostPathRw", { subject })
        : t("grantHostPathRo", { subject });
    case "host-network":
      return t("grantHostNetwork");
    case "device":
      return t("grantDevice", { subject });
    case "gpu":
      return t("grantGpu");
    case "capability":
      return t("grantCapability", { subject });
    case "privileged":
      return t("grantPrivileged");
    case "logging":
      return t("grantLogging");
    case "platform-service":
      if (subject === "overpass") return t("grantOsmQueryEngine");
      return t("grantPlatformService", { subject });
    case "reachable-by-platform":
      return t("grantReachableByPlatform");
    case "peer-services":
      return t("grantPeerServices");
    case "database-role":
      return t("grantDatabaseRole", { subject });
    default:
      return t("grantUnknown", { subject: grant.id });
  }
}

/** What an approval of a grant also covers, where the grant's line cannot say it. */
const GRANT_SCOPES = {
  "host-network": "grantHostNetworkScope",
  gpu: "grantGpuScope",
  logging: "grantLoggingScope",
} as const;

/**
 * Grants that join a network services of other extensions join too; an
 * extension's peer network holds only its own services.
 */
const SHARED_NETWORK_GRANTS = new Set(["platform-service", "reachable-by-platform"]);

/** Only a web address becomes a link: a manifest's changelog is not trusted markup. */
function safeLink(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** What the review adds to a grant's line: a missing host directory, a role's schemas. */
interface GrantNote {
  text: string;
  problem?: boolean;
}

function grantNote(
  t: Translate,
  grant: Grant,
  missingHostPaths: ReadonlySet<string>,
  roles: ReadonlyMap<string, Preview["databaseRoles"][number]>,
): GrantNote | null {
  if (grant.kind === "host-path" && grant.subject && missingHostPaths.has(grant.subject))
    return { text: t("hostPathMissing"), problem: true };
  const role = grant.kind === "database-role" && grant.subject ? roles.get(grant.subject) : null;
  if (!role) return null;
  const searchPath = role.searchPath.join(", ");
  return {
    text:
      role.createSchemas.length > 0
        ? t("databaseRoleSchemas", { schemas: role.createSchemas.join(", "), searchPath })
        : t("databaseRoleNoSchemas", { searchPath }),
  };
}

function GrantLine({ grant, note }: { grant: Grant; note: GrantNote | null }) {
  const t = useTranslations("adminExtensions");
  const host = grant.risk === "host";
  const Icon = host ? ReportProblemIcon : TuneIcon;
  return (
    <Box component="li" sx={{ display: "flex", gap: 1, alignItems: "flex-start", py: 0.25 }}>
      <Icon
        role="img"
        aria-hidden={false}
        aria-label={host ? t("grantRiskHost") : t("grantRiskElevated")}
        fontSize="small"
        color={host ? "error" : "action"}
        sx={{ mt: 0.25 }}
      />
      <Box>
        {/* Focusable, so the identifier opens from the keyboard too; a long press opens it on touch. */}
        <Tooltip title={grant.id} describeChild>
          <Typography
            component="span"
            variant="body2"
            tabIndex={0}
            sx={{ overflowWrap: "anywhere" }}
          >
            {grantText(t, grant)}
          </Typography>
        </Tooltip>
        {note && (
          <Typography
            variant="caption"
            component="p"
            sx={{
              color: note.problem ? "error.main" : "text.secondary",
              fontWeight: note.problem ? 600 : undefined,
              overflowWrap: "anywhere",
            }}
          >
            {note.text}
          </Typography>
        )}
      </Box>
    </Box>
  );
}

function plainList(items: readonly string[]) {
  return (
    // A marker per item: wrapped problems would otherwise read as one paragraph.
    <Box component="ul" sx={{ my: 0.5, pl: 2.5, listStyleType: "disc" }}>
      {items.map((item) => (
        <Typography component="li" variant="body2" key={item} sx={{ overflowWrap: "anywhere" }}>
          {item}
        </Typography>
      ))}
    </Box>
  );
}

function UpdateChanges({ preview }: { preview: Preview }) {
  const t = useTranslations("adminExtensions");
  const headingId = useId();
  const changes = preview.changes;
  if (!changes) return null;
  const names = new Map(preview.services.map((service) => [service.id, service.name]));
  const added = changes.grants.filter((change) => change.added.length > 0);
  const removed = changes.grants.filter((change) => change.removed.length > 0);
  const nothing =
    added.length === 0 &&
    removed.length === 0 &&
    changes.addedHostPorts.length === 0 &&
    changes.addedRequiredSettings.length === 0 &&
    changes.addedIntegrations.length === 0 &&
    !changes.addedCode.backend &&
    !changes.addedCode.web &&
    changes.trustChange === null;
  const grantList = (ids: readonly string[]) =>
    plainList(ids.map((id) => grantText(t, grantFromId(id))));
  return (
    <Box component="section" aria-labelledby={headingId}>
      <Typography id={headingId} variant="subtitle2" component="h3">
        {t("whatChanges")}
      </Typography>
      {nothing ? (
        <Typography variant="body2">{t("noNewAccess")}</Typography>
      ) : (
        <Stack sx={{ gap: 0.5 }}>
          {added.map((change) => (
            <Box key={`added:${change.serviceId}`}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {t("changesAddedGrants", { name: names.get(change.serviceId) ?? change.serviceId })}
              </Typography>
              {grantList(change.added)}
            </Box>
          ))}
          {removed.map((change) => (
            <Box key={`removed:${change.serviceId}`}>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {t("changesRemovedGrants", {
                  name: names.get(change.serviceId) ?? change.serviceId,
                })}
              </Typography>
              {grantList(change.removed)}
            </Box>
          ))}
          {changes.addedHostPorts.length > 0 && (
            <Box>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {t("changesHostPorts")}
              </Typography>
              {plainList(changes.addedHostPorts)}
            </Box>
          )}
          {changes.addedRequiredSettings.length > 0 && (
            <Box>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {t("changesRequiredSettings")}
              </Typography>
              {plainList(changes.addedRequiredSettings)}
            </Box>
          )}
          {changes.addedIntegrations.length > 0 && (
            <Box>
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {t("changesAddedIntegrations")}
              </Typography>
              {plainList(changes.addedIntegrations)}
            </Box>
          )}
          {changes.addedCode.backend && (
            <Alert severity="warning">{t("changesAddedCodeApi")}</Alert>
          )}
          {changes.addedCode.web && (
            <Alert severity="warning">{t("changesAddedCodeBrowser")}</Alert>
          )}
          {changes.trustChange && (
            <Alert severity="warning">
              {t("changesTrust", {
                from: changes.trustChange.from,
                to: changes.trustChange.to,
              })}
            </Alert>
          )}
        </Stack>
      )}
    </Box>
  );
}

function ServiceCard({
  service,
  missingHostPaths,
  roles,
}: {
  service: Preview["services"][number];
  missingHostPaths: ReadonlySet<string>;
  roles: ReadonlyMap<string, Preview["databaseRoles"][number]>;
}) {
  const t = useTranslations("adminExtensions");
  const translate = useStoredTranslation();
  // Host-level grants first; the platform's order within each risk.
  const grants = [
    ...service.grants.filter((grant) => grant.risk === "host"),
    ...service.grants.filter((grant) => grant.risk !== "host"),
  ];
  const scopes = [...new Set(grants.map((grant) => grant.kind))].flatMap((kind) =>
    kind in GRANT_SCOPES ? [GRANT_SCOPES[kind as keyof typeof GRANT_SCOPES]] : [],
  );
  const digest = service.imageDigest.replace(/^sha256:/, "").slice(0, 12);
  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Stack direction="row" sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}>
        <Typography variant="subtitle2" component="h3" sx={{ flexGrow: 1 }}>
          {service.name} v{service.version}
        </Typography>
        <SecurityChip rating={service.securityRating} />
      </Stack>
      <Typography
        variant="caption"
        component="div"
        sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
      >
        {t("repositoryCommit", { commit: service.repositoryCommit })}
      </Typography>
      <Typography
        variant="caption"
        component="div"
        sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
      >
        {t("imageDigest", { digest })}
      </Typography>
      {service.securityRating.factors.length > 0 && (
        <Box
          component="ul"
          aria-label={t("ratingFactors")}
          sx={{ my: 0.25, pl: 2.5, color: "text.secondary" }}
        >
          {ratingLabels(service.securityRating, translate).map((factor) => (
            <Typography component="li" variant="caption" key={factor}>
              {factor}
            </Typography>
          ))}
        </Box>
      )}
      {service.optional && (
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {t("optionalService")}
        </Typography>
      )}
      {grants.length === 0 ? (
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {t("noGrants")}
        </Typography>
      ) : (
        <Box component="ul" sx={{ listStyle: "none", m: 0, mt: 0.5, p: 0 }}>
          {grants.map((grant) => (
            <GrantLine
              key={grant.id}
              grant={grant}
              note={grantNote(t, grant, missingHostPaths, roles)}
            />
          ))}
        </Box>
      )}
      {scopes.map((scope) => (
        <Typography key={scope} variant="caption" component="p" sx={{ color: "text.secondary" }}>
          {t(scope)}
        </Typography>
      ))}
    </Paper>
  );
}

/** What the dialog shows of the job a confirmed install or update started. */
export interface ExtensionInstallJobView {
  /** `recovering`: it failed, its rollback did not finish, and it waits to be recovered. */
  status: "running" | "succeeded" | "failed" | "unobservable" | "recovering";
  jobId?: string;
  /** What a job pending recovery left in place and when it is tried again. */
  recovery?: PendingRecovery | null;
  failedStep?: string | null;
  message?: string | null;
  /**
   * What the failed job's rollback reported: it undid everything, or it did
   * not finish and names what is still in place (an empty list when it cannot
   * say). Null when the job reports no rollback.
   */
  rollback?:
    | { outcome: "completed"; leftStopped?: readonly string[] }
    | { outcome: "incomplete"; leftBehind: readonly string[] }
    | null;
}

const STEP_GROUPS: Record<string, string> = {
  preflight: "preflight",
  review: "review",
  backup: "backup",
  "settings.stage": "settings",
  "names.claim": "names",
  "repository.publish": "repository",
  "database.provision": "database",
  "selection.enable": "selection",
  render: "render",
  pull: "pull",
  start: "start",
  "health.wait": "health",
  "integration.publish": "integration",
  reload: "reload",
  bookkeeping: "bookkeeping",
};

function JobOutcome({
  job,
  action,
  name,
}: {
  job: ExtensionInstallJobView;
  action: "install" | "update";
  name: string;
}) {
  const t = useTranslations("adminExtensions");
  if (job.status === "running")
    return (
      <Stack direction="row" role="status" sx={{ gap: 1.5, alignItems: "center" }}>
        <CircularProgress size={20} aria-hidden />
        <Box>
          <Typography variant="body2">{t("jobRunning", { action, name })}</Typography>
          <Typography variant="caption" component="p" sx={{ color: "text.secondary", mt: 0.5 }}>
            {t("jobRunningHealthWait")}
          </Typography>
        </Box>
      </Stack>
    );
  if (job.status === "succeeded")
    return <Alert severity="success">{t("jobSucceeded", { action, name })}</Alert>;
  if (job.status === "unobservable")
    return <Alert severity="warning">{t("unableToObserveTheOperation")}</Alert>;
  const step = job.failedStep ? (STEP_GROUPS[job.failedStep.split(":")[0] ?? ""] ?? "other") : null;
  if (job.status === "recovering" && job.jobId && job.recovery)
    return (
      <Stack sx={{ gap: 1 }}>
        {step && <Typography variant="body2">{t("jobFailedStep", { step })}</Typography>}
        <JobRecoveryRetry jobId={job.jobId} recovery={job.recovery} />
      </Stack>
    );
  return (
    <Alert severity="error">
      <AlertTitle>{t("jobFailedTitle", { action })}</AlertTitle>
      {step && <Typography variant="body2">{t("jobFailedStep", { step })}</Typography>}
      {job.message && (
        <Typography variant="body2" sx={{ overflowWrap: "anywhere", mt: 0.5 }}>
          {job.message}
        </Typography>
      )}
      <RollbackOutcome rollback={job.rollback ?? null} />
    </Alert>
  );
}

/** A refusal: the platform's server text, or a coded refusal in the reader's words with its detail. */
function RefusalAlert({ refusal }: { refusal: string | ExtensionRefusal }) {
  const t = useTranslations("adminExtensions");
  if (typeof refusal === "string") return <Alert severity="error">{refusal}</Alert>;
  const [first, ...more] = refusal.detail;
  return (
    <Alert severity="error">
      {first === undefined ? (
        t(refusal.message)
      ) : (
        <>
          <AlertTitle>{t(refusal.message)}</AlertTitle>
          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {first}
          </Typography>
          {more.length > 0 && plainList(more)}
        </>
      )}
    </Alert>
  );
}

/** Why the platform refused to review an extension at all, before there is a review to show. */
export function ExtensionRefusalDialog({
  refusal,
  action,
  onClose,
}: {
  refusal: ExtensionRefusal | null;
  action: "install" | "update";
  onClose: () => void;
}) {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  // The last refusal stays rendered while the dialog fades out.
  const last = useRef(refusal);
  if (refusal) last.current = refusal;
  const shown = refusal ?? last.current;
  return (
    <Dialog open={refusal !== null} onClose={onClose} fullWidth maxWidth="sm" scroll="paper">
      <DialogTitle>
        {t(action === "update" ? "cannotUpdateTitle" : "cannotInstallTitle")}
      </DialogTitle>
      <DialogContent>{shown && <RefusalAlert refusal={shown} />}</DialogContent>
      <DialogActions>
        <Button onClick={onClose} autoFocus>
          {tCommon("close")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** Says it was undone only when the rollback says so. */
function RollbackOutcome({ rollback }: { rollback: ExtensionInstallJobView["rollback"] }) {
  const t = useTranslations("adminExtensions");
  if (!rollback) return null;
  if (rollback.outcome === "completed")
    return (
      <Typography variant="body2" sx={{ mt: 0.5 }}>
        {rollback.leftStopped?.length
          ? t("jobLeftStopped", { services: rollback.leftStopped.join(", ") })
          : t("jobRolledBack")}
      </Typography>
    );
  if (rollback.leftBehind.length === 0)
    return (
      <Typography variant="body2" sx={{ mt: 0.5 }}>
        {t("jobRollbackUnknown")}
      </Typography>
    );
  return (
    <Box sx={{ mt: 0.5 }}>
      <Typography variant="body2">{t("jobLeftBehind")}</Typography>
      {plainList(rollback.leftBehind)}
    </Box>
  );
}

/**
 * Per capability the extension provides, the other installed extensions that
 * already provide it, by display name where the installed list has one. An
 * extension providing it with several services is named once.
 */
function otherCapabilityProviders(
  preview: Preview,
  extensionNames: ReadonlyMap<string, string> | undefined,
): { capability: string; names: string[] }[] {
  return preview.providedCapabilities.flatMap(({ capability, otherProviders }) => {
    const names = [...new Set(otherProviders.map(({ extensionId }) => extensionId))].map(
      (id) => extensionNames?.get(id) ?? id,
    );
    return names.length > 0 ? [{ capability, names }] : [];
  });
}

/** Whether a container gets access that reaches the host. */
function hasHostGrants(preview: Preview): boolean {
  return preview.services.some((service) => service.grants.some((grant) => grant.risk === "host"));
}

/**
 * Full access to the instance: code the API loads into its own process,
 * browser code, which runs unsandboxed with the session of whoever opens the
 * page, administrators included, or a container whose grants reach the host
 * the instance runs on.
 */
function hasFullAccess(preview: Preview): boolean {
  return preview.code.backend || preview.code.web || hasHostGrants(preview);
}

/**
 * What the extension's code and containers can reach, from the review's
 * facts and no more: code in the API process has full access; browser code
 * acts with the page's full access for every visitor; host-level grants reach
 * what they open on the host; other containers stay isolated but for the
 * access listed.
 */
function ConsentNotice({ preview, action }: { preview: Preview; action: "install" | "update" }) {
  const t = useTranslations("adminExtensions");
  const community = preview.sourceTrust === "community";
  const full = hasFullAccess(preview);
  const host = hasHostGrants(preview);
  const lines = [
    ...(preview.code.backend ? [community ? t("fullAccessBody") : t("fullAccessNotice")] : []),
    ...(preview.code.web ? [t("consentBrowserCode")] : []),
    ...(host ? [t("consentHostGrants")] : []),
    ...(!host && preview.services.length > 0 ? [t("consentIsolatedContainers")] : []),
    t("consentTrustPublisher", { action }),
  ];
  return (
    <Alert severity={full ? "warning" : "info"}>
      {community && (
        <AlertTitle>
          {full
            ? t("fullAccessTitle", { name: preview.extension.name })
            : t("limitedAccessTitle", { name: preview.extension.name })}
        </AlertTitle>
      )}
      {lines.map((line) => (
        <Typography key={line} variant="body2" sx={{ "& + &": { mt: 0.5 } }}>
          {line}
        </Typography>
      ))}
    </Alert>
  );
}

function ReviewContent({
  preview,
  busy,
  action,
  onClose,
  onConfirm,
  job,
  error,
  fieldErrors,
  onEdit,
  extensionNames,
}: {
  preview: Preview;
  busy: boolean;
  action: "install" | "update";
  onClose: () => void;
  onConfirm: (input: {
    confirmation: string;
    settings: Record<string, string>;
    backup?: boolean;
  }) => void;
  job?: ExtensionInstallJobView | null;
  error?: string | ExtensionRefusal | null;
  fieldErrors?: Readonly<Record<string, string>>;
  onEdit?: () => void;
  extensionNames?: ReadonlyMap<string, string>;
}) {
  const t = useTranslations("adminExtensions");
  const translate = useStoredTranslation();
  const tCommon = useTranslations("common");
  const [values, setValues] = useState<Record<string, string>>({});
  const [trusted, setTrusted] = useState(false);
  const [backup, setBackup] = useState(true);
  // Entered secrets are held no longer than one request: once it is answered,
  // accepted or refused, they are entered again for the next one.
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const secret = new Set(
        preview.settings.filter((setting) => setting.secret).map(({ key }) => key),
      );
      setValues((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => !secret.has(key))),
      );
    }
    wasBusy.current = busy;
  }, [busy, preview.settings]);
  const edit = (next: Record<string, string>) => {
    setValues(next);
    onEdit?.();
  };
  const community = preview.sourceTrust === "community";
  const changelog = safeLink(preview.changelog);
  const hostPorts = preview.services.flatMap((service) =>
    service.hostPorts.map((port) => ({ service: service.name, port })),
  );
  const shared = preview.services.some((service) =>
    service.grants.some((grant) => SHARED_NETWORK_GRANTS.has(grant.kind)),
  );
  const missingHostPaths = new Set(preview.missingHostPaths);
  const roles = new Map(preview.databaseRoles.map((role) => [role.name, role]));
  const missing = missingRequiredSettings(preview.settings, values);
  const confirmation = preview.problems.length === 0 ? preview.confirmation : null;
  const ready = Boolean(confirmation) && missing.length === 0 && (!community || trusted);
  const confirm = () => {
    if (!confirmation || !ready) return;
    const settings = Object.fromEntries(
      Object.entries(values).filter(([, value]) => value.trim() !== ""),
    );
    onConfirm(
      action === "update" ? { confirmation, settings, backup } : { confirmation, settings },
    );
  };

  if (job)
    return (
      <>
        <DialogContent>
          <Stack sx={{ gap: 2, mt: 0.5 }}>
            <JobOutcome job={job} action={action} name={preview.extension.name} />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} autoFocus>
            {job.status === "succeeded" ? tCommon("done") : tCommon("close")}
          </Button>
        </DialogActions>
      </>
    );

  return (
    <>
      <DialogContent>
        <Stack sx={{ gap: 2, mt: 0.5 }}>
          {preview.problems.length > 0 && (
            <Alert severity="error">
              <AlertTitle>
                {t(action === "update" ? "cannotUpdateTitle" : "cannotInstallTitle")}
              </AlertTitle>
              {plainList(preview.problems)}
            </Alert>
          )}

          <ConsentNotice preview={preview} action={action} />
          {community && (
            <FormControlLabel
              control={
                <Checkbox
                  checked={trusted}
                  disabled={busy}
                  required
                  onChange={(event) => setTrusted(event.target.checked)}
                />
              }
              label={
                hasFullAccess(preview)
                  ? action === "update"
                    ? t("fullAccessConfirmUpdate")
                    : t("fullAccessConfirm")
                  : t("limitedAccessConfirm", { action })
              }
            />
          )}

          <Box>
            {!community && (
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {t("trustVerified")}
              </Typography>
            )}
            {changelog && (
              <Link
                href={safeHref(changelog)}
                target="_blank"
                rel="noopener noreferrer"
                variant="body2"
              >
                {t("viewChangelog")}
              </Link>
            )}
          </Box>

          <UpdateChanges preview={preview} />

          <IntegrationList integrations={preview.integrations} />

          {preview.services.length === 0 ? (
            <Typography variant="body2">{t("thisExtensionContainsNoService")}</Typography>
          ) : (
            preview.services.map((service) => (
              <ServiceCard
                key={service.id}
                service={service}
                missingHostPaths={missingHostPaths}
                roles={roles}
              />
            ))
          )}

          {hostPorts.length > 0 ? (
            <Alert severity="warning">
              {t("thisExtensionPublishesHostPorts")}
              <Box component="ul" sx={{ mb: 0, pl: 2.5 }}>
                {hostPorts.map(({ service, port }) => (
                  <Box
                    component="li"
                    key={`${service}:${port.bindAddress}:${port.host}:${port.container}:${port.protocol}`}
                    sx={{ overflowWrap: "anywhere" }}
                  >
                    {service}: <code>{effectivePortLabel(port)}</code>
                  </Box>
                ))}
              </Box>
            </Alert>
          ) : (
            preview.services.length > 0 && (
              <Alert severity="success">{t("noHostPortsWillBe")}</Alert>
            )
          )}

          {preview.warnings.length > 0 && (
            // The review's notes are the platform's English text: a title in
            // the reader's words, the notes as its detail.
            <Alert severity="info">
              <AlertTitle>{t("reviewWarningsTitle", { action })}</AlertTitle>
              {plainList(warningLabels(preview, translate))}
            </Alert>
          )}
          {shared && <Alert severity="info">{t("sharedNetworkNotice")}</Alert>}
          {otherCapabilityProviders(preview, extensionNames).map(({ capability, names }) => (
            <Alert key={capability} severity="warning" sx={{ overflowWrap: "anywhere" }}>
              {t("capabilityAlreadyProvided", {
                capability,
                names: names.join(", "),
                count: names.length,
              })}
            </Alert>
          ))}

          {preview.settings.length > 0 && (
            <Box>
              <Typography variant="subtitle2" component="h3" sx={{ mb: 1 }}>
                {t("settingsHeading")}
              </Typography>
              <ExtensionSettingsForm
                settings={preview.settings}
                values={values}
                onChange={edit}
                disabled={busy}
                errors={fieldErrors}
              />
            </Box>
          )}

          {action === "update" && (
            <FormControlLabel
              control={
                <Checkbox
                  checked={backup}
                  disabled={busy}
                  onChange={(event) => setBackup(event.target.checked)}
                />
              }
              label={t("backupBeforeUpdate")}
            />
          )}

          {error && <RefusalAlert refusal={error} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {confirmation ? tCommon("cancel") : tCommon("close")}
        </Button>
        {confirmation && (
          <Button variant="contained" color="warning" onClick={confirm} disabled={busy || !ready}>
            {action === "update" ? t("updateExtension") : t("installExtension")}
          </Button>
        )}
      </DialogActions>
    </>
  );
}

/**
 * The one review an administrator approves before an extension is installed
 * or updated: the access its code and services get, its host ports, what an
 * update changes, and the settings it needs. After the confirmation the
 * dialog follows the job it started.
 */
export function ExtensionInstallReviewDialog({
  preview,
  busy,
  action,
  onClose,
  onConfirm,
  job = null,
  error = null,
  fieldErrors,
  onEdit,
  extensionNames,
}: {
  preview: AdminExtensionInstallPreview | null;
  busy: boolean;
  action: "install" | "update";
  onClose: () => void;
  /** `backup` is set only for `action: "update"`. */
  onConfirm: (input: {
    confirmation: string;
    settings: Record<string, string>;
    backup?: boolean;
  }) => void;
  /** The job the confirmation started, once it was accepted. */
  job?: ExtensionInstallJobView | null;
  /** Why the last confirmation was refused. */
  error?: string | ExtensionRefusal | null;
  /** Refusals of entered settings, by key. */
  fieldErrors?: Readonly<Record<string, string>>;
  /** Called when a setting is edited: the last refusal no longer describes what is entered. */
  onEdit?: () => void;
  /** Display names of the installed extensions, by id; the review itself carries only ids. */
  extensionNames?: ReadonlyMap<string, string>;
}) {
  const t = useTranslations("adminExtensions");
  // The last review stays rendered while the dialog fades out after it closes.
  const last = useRef(preview);
  if (preview) last.current = preview;
  const shown = preview ?? last.current;
  return (
    <Dialog
      open={preview !== null}
      onClose={busy ? undefined : onClose}
      fullWidth
      maxWidth="sm"
      scroll="paper"
    >
      {shown && (
        <>
          <DialogTitle>
            {t("reviewExtension", {
              name: shown.extension.name,
              version: shown.extension.version,
            })}
          </DialogTitle>
          <ReviewContent
            // A new review starts with nothing entered and nothing acknowledged.
            key={`${shown.extension.id}:${shown.confirmation ?? "none"}`}
            preview={shown}
            busy={busy}
            action={action}
            onClose={onClose}
            onConfirm={onConfirm}
            job={job}
            error={error}
            fieldErrors={fieldErrors}
            onEdit={onEdit}
            extensionNames={extensionNames}
          />
        </>
      )}
    </Dialog>
  );
}
