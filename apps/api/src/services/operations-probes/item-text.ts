import {
  ATTENTION_DETAIL_MAX_LENGTH,
  type AttentionAction,
  type AttentionInput,
} from "@openmapx/core/api-contracts";

/**
 * The stored text of an operations item. The title is the only text a
 * notification carries, so it names the problem on its own; fallback titles are
 * written in English and never carry personal data.
 */
export interface OperationsItemText {
  code: string;
  params: Record<string, string | number>;
  title: string;
  detail?: string;
  action: AttentionAction;
}

// An attention action's href allows only these characters in a path segment
// and a query value; a value outside them is left out, never percent-encoded.
const SAFE_VALUE = /^[A-Za-z0-9._~-]+$/;

/** The value when it can stand in an action's path segment or query, otherwise null. */
export function safeHrefValue(value: string): string | null {
  return SAFE_VALUE.test(value) && value !== "." && value !== ".." ? value : null;
}

const SERVICES_HREF = "/admin/system/services";
const HEALTH_HREF = "/admin/system/health";
const NOTIFICATIONS_HREF = "/admin/settings/notifications";
const JOBS_HREF = "/admin/activity?tab=jobs";

/** The Activity link that opens one job, or the job list when the id does not fit a link. */
export function jobHref(jobId: string, source: "application" | "data-manager"): string {
  const id = safeHrefValue(jobId);
  return id ? `${JOBS_HREF}&job=${id}&jobSource=${source}` : JOBS_HREF;
}

const openService = (serviceId: string): AttentionAction => {
  const id = safeHrefValue(serviceId);
  return { label: "Open service", href: id ? `${SERVICES_HREF}/${id}` : SERVICES_HREF };
};
const openJob = (jobId: string, source: "application" | "data-manager"): AttentionAction => ({
  label: "Open job",
  href: jobHref(jobId, source),
});
const openHealth: AttentionAction = { label: "Open Health", href: HEALTH_HREF };
// The Deployment page holds the domain and the ACME email the certificate is issued for.
const openDeployment: AttentionAction = {
  label: "Open Deployment",
  href: "/admin/system/deployment",
};
const openNotificationSettings: AttentionAction = {
  label: "Open settings",
  href: NOTIFICATIONS_HREF,
};

/** Titles, details and actions of every item the operations sweep, watchdog and dispatcher raise. */
export const OPERATIONS_ITEM_TEXT = {
  "host-status-stale": ({ errorClass }: { errorClass: string }): OperationsItemText => ({
    code: "host-status-stale",
    params: { errorClass },
    title: "Host service status is unavailable",
    detail: `Check the host timer for openmapx services recover-due (${errorClass}).`,
    action: { label: "Open Services", href: SERVICES_HREF },
  }),
  "service-unhealthy": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    code: "service-unhealthy",
    params: { serviceId },
    title: `Service ${serviceId} is unhealthy`,
    action: openService(serviceId),
  }),
  "service-stopped": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    code: "service-stopped",
    params: { serviceId },
    title: `Service ${serviceId} is stopped`,
    action: openService(serviceId),
  }),
  "service-unverified": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    code: "service-unverified",
    params: { serviceId },
    title: `OpenMapX cannot verify the container of ${serviceId}`,
    action: openService(serviceId),
  }),
  "service-crash-loop": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    code: "service-crash-loop",
    params: { serviceId },
    title: `Service ${serviceId} keeps restarting`,
    action: openService(serviceId),
  }),
  "service-watchdog-restarted": ({
    serviceId,
    jobId,
  }: {
    serviceId: string;
    jobId: string;
  }): OperationsItemText => ({
    code: "service-watchdog-restarted",
    params: { serviceId },
    title: `The watchdog tried to restart ${serviceId}`,
    action: openJob(jobId, "application"),
  }),
  "service-watchdog-exhausted": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    code: "service-watchdog-exhausted",
    params: { serviceId },
    title: `The watchdog reached its hourly restart limit for ${serviceId}`,
    action: openService(serviceId),
  }),
  "storage-low": ({
    filesystem,
    sharedWith = [],
  }: {
    filesystem: string;
    sharedWith?: readonly string[];
  }): OperationsItemText => ({
    code: "storage-low",
    params: { filesystems: [filesystem, ...sharedWith].join(", ") },
    title: `Disk space low (${[filesystem, ...sharedWith].join(", ")})`,
    action: openHealth,
  }),
  "job-failed": ({
    type,
    jobId,
    source,
    error,
  }: {
    type: string;
    jobId: string;
    source: "application" | "data-manager";
    error?: string | null;
  }): OperationsItemText => ({
    code: "job-failed",
    params: { type },
    title: `${type} failed`,
    ...(error ? { detail: error.slice(0, ATTENTION_DETAIL_MAX_LENGTH) } : {}),
    action: openJob(jobId, source),
  }),
  "job-recovery-required": ({
    type,
    jobId,
    source,
  }: {
    type: string;
    jobId: string;
    source: "application" | "data-manager";
  }): OperationsItemText => ({
    code: "job-recovery-required",
    params: { type, source },
    title: `A job needs recovery: ${type}`,
    detail:
      source === "data-manager"
        ? "Data Manager has not settled it yet. It tries again about every 10 seconds, and " +
          "other data jobs may be refused until then. On the host, `openmapx services logs " +
          "data-manager` shows what it waits for. Make sure that service runs: " +
          "`transitous-runner`, `motis` and `motis-staging` for transit jobs, `valhalla` for " +
          "traffic jobs."
        : "Its outcome is unknown. On the host, run `openmapx control status` to see the open " +
          "operation, then `openmapx control resolve --op <key> --as committed|failed` once you " +
          "know whether it took effect.",
    action: openJob(jobId, source),
  }),
  "integration-load-failed": ({ integrationId }: { integrationId: string }): OperationsItemText => {
    const id = safeHrefValue(integrationId);
    return {
      code: "integration-load-failed",
      params: { integrationId },
      title: `Integration ${integrationId} failed to load`,
      action: {
        label: "Open integration",
        href: id ? `/admin/integrations/${id}` : "/admin/integrations",
      },
    };
  },
  "geocoding-empty": (): OperationsItemText => ({
    code: "geocoding-empty",
    params: {},
    title: "No selected geocoding provider is available",
    action: { label: "Open geocoding", href: "/admin/integrations/geocoding" },
  }),
  "integration-unhealthy": ({ integrationId }: { integrationId: string }): OperationsItemText => {
    const id = safeHrefValue(integrationId);
    return {
      code: "integration-unhealthy",
      params: { integrationId },
      title: `Integration ${integrationId} is unreachable`,
      action: {
        label: "Open integration",
        href: id ? `/admin/integrations/${id}` : "/admin/integrations",
      },
    };
  },
  // The Activity type of a task run is `<id>:<task>`, and `:` cannot stand in
  // an action's query, so the link opens the list of every task run.
  "integration-task-failing": ({
    integrationId,
    task,
  }: {
    integrationId: string;
    task: string;
  }): OperationsItemText => ({
    code: "integration-task-failing",
    params: { integrationId, task },
    title: `Task ${task} of ${integrationId} keeps failing`,
    action: { label: "Open runs", href: `${JOBS_HREF}&source=integration-task` },
  }),
  "tls-certificate-expiring": ({ days }: { days: number }): OperationsItemText => ({
    code: days < 0 ? "tls-certificate-expired" : "tls-certificate-expiring",
    params: { days },
    title:
      days < 0
        ? "The TLS certificate has expired"
        : `The TLS certificate expires in ${days} ${days === 1 ? "day" : "days"}`,
    action: openDeployment,
  }),
  "tls-certificate-untrusted": (): OperationsItemText => ({
    code: "tls-certificate-untrusted",
    params: {},
    title: "The TLS certificate is not trusted",
    action: openDeployment,
  }),
  "notifications-unconfigured": (): OperationsItemText => ({
    code: "notifications-unconfigured",
    params: {},
    title: "No notification channel can reach an administrator",
    action: openNotificationSettings,
  }),
  "notification-delivery-failing": ({ channel }: { channel: string }): OperationsItemText => ({
    code: "notification-delivery-failing",
    params: { channel },
    title: `Notifications by ${channel} are failing`,
    action: openNotificationSettings,
  }),
} as const;

/** The attention item of an operations key with its stored text. */
export function operationsItem(
  key: string,
  severity: AttentionInput["severity"],
  text: OperationsItemText,
  extra: Pick<AttentionInput, "clearance" | "occurrenceRef"> = {},
): AttentionInput {
  return {
    key,
    severity,
    source: "operations",
    ...text,
    ...extra,
  };
}
