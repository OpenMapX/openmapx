import type { ServiceStatus } from "../services/integration-health.js";

/**
 * The subset of a status entry that is safe for an unauthenticated caller.
 * `url` and `error` are withheld: interpolated health-check URLs can carry
 * third-party credentials, and both fields disclose internal hostnames, ports
 * and database/queue coordinates. Per-service up/down is already public via
 * `/api/capabilities`, so keeping it here adds no new disclosure.
 */
type PublicServiceStatus = Omit<ServiceStatus, "url" | "error">;

export function toPublicStatus(service: ServiceStatus): PublicServiceStatus {
  return {
    id: service.id,
    name: service.name,
    category: service.category,
    status: service.status,
    responseTime: service.responseTime,
  };
}
