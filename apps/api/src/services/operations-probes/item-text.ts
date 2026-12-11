import {
  ATTENTION_DETAIL_MAX_LENGTH,
  type AttentionAction,
  type AttentionInput,
} from "@openmapx/core/api-contracts";

/**
 * The stored text of an operations item. The title is the only text a
 * notification carries, so it names the problem on its own; titles are shown
 * verbatim, written in English and never carry personal data.
 */
export interface OperationsItemText {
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
  "ops-agent-unreachable": ({ errorClass }: { errorClass: string }): OperationsItemText => ({
    title: "The operations agent does not answer or refuses the API",
    detail: `Last error: ${errorClass}`,
    action: { label: "Open Services", href: SERVICES_HREF },
  }),
  "service-unhealthy": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    title: `Service ${serviceId} is unhealthy`,
    action: openService(serviceId),
  }),
  "service-stopped": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    title: `Service ${serviceId} is stopped`,
    action: openService(serviceId),
  }),
  "service-unverified": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    title: `OpenMapX cannot verify the container of ${serviceId}`,
    action: openService(serviceId),
  }),
  "service-crash-loop": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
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
    title: `The watchdog restarted ${serviceId}`,
    action: openJob(jobId, "application"),
  }),
  "service-watchdog-exhausted": ({ serviceId }: { serviceId: string }): OperationsItemText => ({
    title: `The watchdog gave up restarting ${serviceId}`,
    action: openService(serviceId),
  }),
  "storage-low": ({
    filesystem,
    sharedWith = [],
  }: {
    filesystem: string;
    sharedWith?: readonly string[];
  }): OperationsItemText => ({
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
    title: `A job needs recovery: ${type}`,
    detail:
      "Its outcome is unknown. On the host, run `openmapx control status` to see the open " +
      "operation, then `openmapx control resolve --op <key> --as committed|failed` once you " +
      "know whether it took effect.",
    action: openJob(jobId, source),
  }),
  "integration-load-failed": ({ integrationId }: { integrationId: string }): OperationsItemText => {
    const id = safeHrefValue(integrationId);
    return {
      title: `Integration ${integrationId} failed to load`,
      action: {
        label: "Open integration",
        href: id ? `/admin/integrations/${id}` : "/admin/integrations",
      },
    };
  },
  "geocoding-empty": (): OperationsItemText => ({
    title: "No selected geocoding provider is available",
    action: { label: "Open geocoding", href: "/admin/integrations/geocoding" },
  }),
  "integration-unhealthy": ({ integrationId }: { integrationId: string }): OperationsItemText => {
    const id = safeHrefValue(integrationId);
    return {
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
    title: `Task ${task} of ${integrationId} keeps failing`,
    action: { label: "Open runs", href: `${JOBS_HREF}&source=integration-task` },
  }),
  "tls-certificate-expiring": ({ days }: { days: number }): OperationsItemText => ({
    title:
      days < 0
        ? "The TLS certificate has expired"
        : `The TLS certificate expires in ${days} ${days === 1 ? "day" : "days"}`,
    action: openDeployment,
  }),
  "tls-certificate-untrusted": (): OperationsItemText => ({
    title: "The TLS certificate is not trusted",
    action: openDeployment,
  }),
  "notifications-unconfigured": (): OperationsItemText => ({
    title: "No notification channel is configured",
    action: openNotificationSettings,
  }),
  "notification-delivery-failing": ({ channel }: { channel: string }): OperationsItemText => ({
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
    title: text.title,
    ...(text.detail ? { detail: text.detail } : {}),
    action: text.action,
    ...extra,
  };
}
