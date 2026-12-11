import type { AdminActivityJobDetail } from "@openmapx/core/api-contracts";
import reportFixture from "../../../packages/core/src/diagnostics/__fixtures__/report-v1.json" with {
  type: "json",
};

export const HEALTH_STATES = [
  "healthy",
  "failing",
  "running",
  "report",
  "attention",
  "empty",
  "unavailable",
] as const;
/** `attention` has a report as `report` does, with a failing check and a filesystem low on space. */
const withReport = (state: string) => state === "report" || state === "attention";
const failing = (state: string) => state === "failing" || state === "attention";
export const HEALTH_REPORT_ID = "11111111-1111-4111-8111-111111111111";
const RUNNING_ID = "22222222-2222-4222-8222-222222222222";
const AT = "2026-12-10T10:00:00.000Z";

/** A separate view of the frozen document; the compatibility fixture stays untouched. */
export function healthReport() {
  return {
    ...reportFixture,
    generatedAt: AT,
    host: { unavailable: "agent unavailable" },
    omitted: [...reportFixture.omitted, "host: agent unavailable"],
  };
}

export function healthFixture(state: string, url: URL, method: string) {
  const checks = [
    {
      // `attention` fails the service the services list and the attention item report unhealthy.
      id: state === "attention" ? "service.health:pelias" : "service.health:valhalla",
      status: failing(state) ? "fail" : "pass",
      message: failing(state) ? "The service is unhealthy." : "The service is healthy.",
    },
    { id: "env.mode", status: "pass", message: "Deployment mode is configured." },
  ];
  const {
    format: _format,
    formatVersion: _version,
    generatedAt: _at,
    collectedBy: _by,
    logs,
    omitted,
    ...sections
  } = healthReport();
  const reportSummary = {
    bytes: new TextEncoder().encode(JSON.stringify(healthReport())).length,
    sections: Object.fromEntries(
      Object.entries(sections).map(([name, value]) => [
        name,
        value && typeof value === "object" && "unavailable" in value ? "unavailable" : "available",
      ]),
    ),
    omitted,
    logServices: Object.keys(logs.services),
  };
  const latest: AdminActivityJobDetail = {
    source: "application",
    initiator: null,
    id: HEALTH_REPORT_ID,
    type: "system.diagnostics.collect",
    status: "succeeded",
    payload: { report: withReport(state) },
    result: { checks, ...(withReport(state) ? { reportSummary } : {}) },
    error: null,
    progress: 100,
    createdBy: null,
    actorLabel: "System",
    createdAt: AT,
    startedAt: AT,
    finishedAt: AT,
    cancelable: false,
    logs: [],
    stages: [],
  };
  const running: AdminActivityJobDetail = {
    ...latest,
    id: RUNNING_ID,
    status: "running",
    result: null,
    progress: 35,
    finishedAt: null,
  };
  if (url.pathname === "/api/admin/system/storage") {
    if (state === "unavailable") return { status: 503, body: { unavailable: "agent_unavailable" } };
    return {
      body: {
        measuredAt: AT,
        filesystems: [
          {
            id: "data",
            totalBytes: 2 ** 40,
            freeBytes: state === "attention" ? 2 ** 40 / 16 : 2 ** 39,
            totalInodes: 1_000_000,
            freeInodes: 500_000,
            sharedWith: ["backups", "state"],
            level: state === "attention" ? "warning" : "ok",
          },
          {
            id: "docker",
            totalBytes: 2 ** 38,
            freeBytes: 2 ** 36,
            totalInodes: null,
            freeInodes: null,
            sharedWith: [],
            level: "ok",
          },
        ],
      },
    };
  }
  if (url.pathname === "/api/admin/system/diagnostics" && method === "POST")
    return state === "running"
      ? { status: 409, body: { error: "A diagnostics job is already active", jobId: RUNNING_ID } }
      : { body: { ok: true, jobId: RUNNING_ID } };
  if (
    url.pathname === "/api/admin/jobs" &&
    url.searchParams.get("type") === "system.diagnostics.collect" &&
    url.searchParams.get("source") === "application"
  ) {
    const jobs =
      url.searchParams.get("status") === "active"
        ? state === "running"
          ? [running]
          : []
        : state === "empty"
          ? []
          : [latest];
    return {
      body: {
        jobs: jobs.map(({ result: _result, logs: _logs, stages: _stages, ...entry }) => ({
          ...entry,
          actor: null,
        })),
        total: jobs.length,
      },
    };
  }
  if (url.pathname === `/api/admin/jobs/${HEALTH_REPORT_ID}`) return { body: latest };
  if (url.pathname === `/api/admin/jobs/${RUNNING_ID}`) return { body: running };
  return undefined;
}
