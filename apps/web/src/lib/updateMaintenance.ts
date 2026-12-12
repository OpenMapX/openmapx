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

/** How long the API may take to answer its status route before it counts as down. */
export const API_ANSWER_TIMEOUT_MS = 10_000;

/**
 * Answers a proxy gives in place of a stopped API: Traefik's router outlives
 * the API and answers 502, 503 or 504 with a plain-text body.
 */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** Dispatched on `window` when an app request suggests the API stopped answering. */
export const API_TROUBLE_EVENT = "openmapx:api-trouble";

/**
 * Whether the API's public status route answers, past every cache.
 *
 * Down means: no connection, no answer within {@link API_ANSWER_TIMEOUT_MS},
 * an older API's 404 for the route a newer web app knows, or a gateway status
 * whose body is not the API's own status answer. A running API answers 503
 * with its JSON status (`unavailable: true`) when a dependency is down; that
 * API is reachable. Probing `/health` instead would also tell the two apart,
 * but it would not see an older API that lacks the route, which `/api/status`
 * shows as a 404, and the status route is the one the web app already reaches.
 */
export async function apiAnswers(apiUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_ANSWER_TIMEOUT_MS);
  try {
    const response = await fetch(`${apiUrl}/api/status`, {
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (response.status === 404) return false;
    if (!GATEWAY_STATUSES.has(response.status)) return true;
    return await isApiStatusAnswer(response);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a response carries the API's own status body rather than a proxy's error page. */
async function isApiStatusAnswer(response: Response): Promise<boolean> {
  if (!/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) return false;
  const body: unknown = await response.json();
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as Record<string, unknown>).unavailable === "boolean"
  );
}

/**
 * Whether a failed app request suggests the API stopped answering: a network
 * failure (`fetch` rejects with a `TypeError`) or a gateway status, directly
 * or as the error's cause.
 */
export function suggestsApiDown(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 3; depth++) {
    if (
      current instanceof TypeError &&
      /^(?:failed to fetch|fetch failed|load failed|networkerror when attempting to fetch resource\.?|network request failed)$/i.test(
        current.message,
      )
    )
      return true;
    if (typeof current !== "object") return false;
    const { status, cause } = current as { status?: unknown; cause?: unknown };
    if (typeof status === "number" && GATEWAY_STATUSES.has(status)) return true;
    current = cause;
  }
  return false;
}

/** Asks the maintenance gate to check the API now when `error` suggests it is down. */
export function reportApiError(error: unknown): void {
  if (typeof window === "undefined" || !suggestsApiDown(error)) return;
  window.dispatchEvent(new Event(API_TROUBLE_EVENT));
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
