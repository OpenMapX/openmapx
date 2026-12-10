import { publicAdminJobResult } from "./admin-job-failure";

/** `bytes` is the size of the stored form the download serves, measured by the caller. */
export function summarizeDiagnosticsReport(report: Record<string, unknown>, bytes: number) {
  const {
    format: _format,
    formatVersion: _version,
    generatedAt: _at,
    collectedBy: _by,
    logs,
    omitted,
    ...sections
  } = report;
  const serviceLogs = (logs as { services?: Record<string, unknown> } | undefined)?.services ?? {};
  return {
    bytes,
    sections: Object.fromEntries(
      Object.entries(sections).map(([key, value]) => [
        key,
        value && typeof value === "object" && "unavailable" in value ? "unavailable" : "available",
      ]),
    ),
    omitted: Array.isArray(omitted) ? omitted : [],
    logServices: Object.keys(serviceLogs),
  };
}

/** Full reports leave storage only through their audited download. */
export function activityAdminJobResult<T>(result: T): T {
  const publicResult = publicAdminJobResult(result);
  if (!publicResult || typeof publicResult !== "object" || Array.isArray(publicResult))
    return publicResult;
  return Object.fromEntries(Object.entries(publicResult).filter(([key]) => key !== "report")) as T;
}
