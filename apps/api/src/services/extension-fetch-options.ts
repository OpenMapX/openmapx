import { USER_AGENT_ADMIN } from "@openmapx/core";

/**
 * Shared by every catalog, manifest and revocation request. Their URLs come
 * from catalog content, so private hosts stay refused even when the operator
 * allows private feed mirrors; that setting covers feed downloads only.
 */
export const EXTENSION_FETCH_OPTIONS = {
  headers: { "User-Agent": USER_AGENT_ADMIN },
  timeoutMs: 15_000,
  allowPrivateHosts: [] as string[],
};
