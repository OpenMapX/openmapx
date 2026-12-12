import type { AdminOverview, AttentionItem } from "@openmapx/core/api-contracts";

export const ATTENTION_STATES = [
  "empty",
  "mixed",
  "acknowledged",
  "critical",
  "many",
  "operations",
] as const;
const RAISED_AT = "2026-11-19T07:58:00.000Z";
const ACKNOWLEDGED_AT = "2026-11-19T08:12:00.000Z";
function item(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: "service-unhealthy:api",
    severity: "critical",
    source: "operations",
    title: "Service api is unhealthy",
    detail: "The health check failed three times. Open the service to inspect its status.",
    action: { label: "Open service", href: "/admin/system/services/api" },
    clearance: "condition",
    acknowledgedAt: null,
    raisedAt: RAISED_AT,
    updatedAt: RAISED_AT,
    ...overrides,
  };
}
const mixed = () => [
  item(),
  item({
    key: "platform-update-failed",
    severity: "warning",
    source: "platform",
    title: "The platform update failed",
    detail: "Review the update before trying again.",
    action: { label: "Open updates", href: "/admin/system/updates" },
  }),
  item({
    key: "backup-restored",
    severity: "info",
    source: "backups",
    title: "An instance backup was restored",
    detail: "Review the restored instance and acknowledge this notice.",
    action: { label: "Open backups", href: "/admin/system/backups" },
    clearance: "acknowledge",
  }),
];
/** Items the operations sweep raises, with the texts and actions the API stores for them. */
const OPERATIONS_AT = "2026-12-10T21:14:00.000Z";
const operations = () => [
  item({
    key: "service-unhealthy:pelias",
    title: "Service pelias is unhealthy",
    detail: null,
    action: { label: "Open service", href: "/admin/system/services/pelias" },
    raisedAt: OPERATIONS_AT,
    updatedAt: OPERATIONS_AT,
  }),
  item({
    key: "storage-low:data",
    severity: "warning",
    title: "Disk space low (data, backups, state)",
    detail: null,
    action: { label: "Open Health", href: "/admin/system/health" },
    raisedAt: "2026-12-10T18:02:00.000Z",
    updatedAt: OPERATIONS_AT,
  }),
  item({
    key: "notification-delivery-failing:webhook",
    severity: "warning",
    title: "Notifications by webhook are failing",
    detail: null,
    action: { label: "Open settings", href: "/admin/settings/notifications" },
    raisedAt: "2026-12-10T21:20:00.000Z",
    updatedAt: "2026-12-10T21:20:00.000Z",
  }),
  item({
    key: "tls-certificate-expiring",
    severity: "warning",
    title: "The TLS certificate expires in 12 days",
    detail: null,
    action: { label: "Open Deployment", href: "/admin/system/deployment" },
    raisedAt: "2026-12-09T06:00:00.000Z",
    updatedAt: "2026-12-10T06:00:00.000Z",
  }),
  item({
    key: "service-watchdog-restarted:photon",
    severity: "info",
    title: "The watchdog queued a restart for photon",
    detail: null,
    action: {
      label: "Open job",
      href: "/admin/activity?tab=jobs&job=job-7a90&jobSource=application",
    },
    clearance: "acknowledge",
    raisedAt: "2026-12-10T04:31:00.000Z",
    updatedAt: "2026-12-10T04:31:00.000Z",
  }),
];

/** Mutable only within one fixture server, so acknowledgement can be exercised without an API. */
export function createAttentionFixture(state: string | undefined, base: unknown) {
  if (state && !ATTENTION_STATES.some((known) => known === state))
    throw new Error(`FIXTURE_ATTENTION_STATE must be one of ${ATTENTION_STATES.join(", ")}.`);
  const overview = base as AdminOverview;
  let items: AttentionItem[] = structuredClone(
    state === "empty"
      ? []
      : state === "mixed"
        ? mixed()
        : state === "acknowledged"
          ? [item({ acknowledgedAt: ACKNOWLEDGED_AT })]
          : state === "critical"
            ? [item()]
            : state === "many"
              ? Array.from({ length: 12 }, (_, index) =>
                  item({
                    key: `service-unhealthy:demo-${index}`,
                    severity: index === 0 ? "critical" : "warning",
                    title: `Service demo-${index} needs attention after repeated health check failures`,
                    detail:
                      "A deliberately long stored detail exercises wrapping at narrow phone widths. Review the service status and logs before changing its configuration.",
                    action: { label: "Open services", href: "/admin/system/services" },
                  }),
                )
              : state === "operations"
                ? operations()
                : overview.attention,
  );
  return (
    pathname: string,
    method: string,
  ): { body: object | string; status?: number } | undefined => {
    if (method === "GET" && pathname === "/api/admin/attention") return { body: { items } };
    if (method === "GET" && pathname === "/api/admin/overview") {
      const counted = items.filter((entry) => entry.severity !== "info");
      return {
        body: {
          ...overview,
          attention: items,
          systemHealth: {
            status: counted.some((entry) => entry.severity === "critical")
              ? "down"
              : counted.length
                ? "degraded"
                : "pass",
            unhealthyCount: counted.length,
          },
          services: overview.services
            ? {
                ...overview.services,
                unhealthy: items.filter((entry) => entry.key.startsWith("service-unhealthy:"))
                  .length,
              }
            : null,
        },
      };
    }
    const match = /^\/api\/admin\/attention\/([^/]+)\/acknowledge$/.exec(pathname);
    if (method !== "POST" || !match?.[1]) return undefined;
    const key = decodeURIComponent(match[1]);
    if (!items.some((entry) => entry.key === key))
      return { status: 404, body: { error: "Unknown item" } };
    items = items
      .map((entry) => (entry.key === key ? { ...entry, acknowledgedAt: ACKNOWLEDGED_AT } : entry))
      .filter((entry) => entry.acknowledgedAt === null || entry.clearance === "condition");
    return { status: 204, body: "" };
  };
}
