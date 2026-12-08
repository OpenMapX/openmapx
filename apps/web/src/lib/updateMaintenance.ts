/** An update in progress, or one that ended without completing. */
export interface UpdateMaintenance {
  version: 1;
  state: "updating" | "failed";
  toRelease: string | null;
}

/**
 * What the web app needs to know about an update while the API is down: the
 * answer of its own `/update-status` route, reduced to the fields the
 * maintenance page shows.
 */
export type UpdateMaintenanceStatus = { version: 1; state: "none" } | UpdateMaintenance;

const UPDATE_STATUS_PATH = "/update-status";

/**
 * Answers that mean the API is not serving: Traefik's router outlives the
 * stopped API and answers 502, 503 or 504, and a newer web app meets an older
 * API's 404 for a route it knows.
 */
const API_DOWN_STATUSES = new Set([404, 502, 503, 504]);

/** Whether the API's public status route answers, past every cache. */
export async function apiAnswers(apiUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${apiUrl}/api/status`, {
      cache: "no-store",
      credentials: "omit",
    });
    return !API_DOWN_STATUSES.has(response.status);
  } catch {
    return false;
  }
}

/** The update in progress or failed, or `null` when there is none or it cannot be read. */
export async function readUpdateMaintenance(): Promise<UpdateMaintenance | null> {
  try {
    const response = await fetch(UPDATE_STATUS_PATH, { cache: "no-store" });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    const { state, toRelease } = body as Record<string, unknown>;
    if (state !== "updating" && state !== "failed") return null;
    return { version: 1, state, toRelease: typeof toRelease === "string" ? toRelease : null };
  } catch {
    return null;
  }
}
