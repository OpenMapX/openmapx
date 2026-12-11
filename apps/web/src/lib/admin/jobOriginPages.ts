const JOB_TYPE_ORIGIN_PAGES: Readonly<Record<string, string>> = {
  "backup.": "/admin/system/backups",
  "extension.": "/admin/extensions",
  "system.update": "/admin/system/updates",
  "system.converge": "/admin/system/updates",
  "system.revert": "/admin/system/updates",
};

/** Return to the confirmation flow that can start a fresh operation. */
export function jobOriginPage(type: string, payload: unknown): string | null {
  if (type.startsWith("service.")) {
    const service =
      payload && typeof payload === "object" && "service" in payload ? payload.service : null;
    return typeof service === "string" && service.length > 0 && service !== "." && service !== ".."
      ? `/admin/system/services/${encodeURIComponent(service)}`
      : null;
  }
  for (const [pattern, page] of Object.entries(JOB_TYPE_ORIGIN_PAGES)) {
    if (pattern.endsWith(".") ? type.startsWith(pattern) : type === pattern) return page;
  }
  return null;
}
