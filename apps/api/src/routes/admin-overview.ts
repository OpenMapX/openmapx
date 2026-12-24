import { attentionHealth } from "@openmapx/core/api-contracts";
import { count, desc, eq, gt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { db } from "../db";
import { adminAuditLog, session, user } from "../db/schema";
import { getAllIntegrations } from "../integration-host";
import { listActivityJobs } from "../services/activity-jobs";
import { listAttention } from "../services/attention";
import { isSelfHostedDeployment } from "../services/deployment-mode";
import { listIntegrationCredentials } from "../services/integration-credential-status";
import { getCachedHealthStatus } from "../services/integration-health";
import { readServiceInventory } from "../services/service-inventory";
import { adminAuditEntry } from "../utils/admin-audit-entry";
import { requiredCredentials } from "../utils/engine-endpoints";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";

/** The operations sweep's key for a service it judged unhealthy, followed by the service id. */
const SERVICE_UNHEALTHY_PREFIX = "service-unhealthy:";

export async function adminOverviewRoute(app: FastifyInstance): Promise<void> {
  registerIntegrationAdminRoute(app, "getAdminOverview", async () => {
    const selfHosted = isSelfHostedDeployment();
    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const [
      [userRow],
      [bannedRow],
      [activeSessionRow],
      integrations,
      recentAudit,
      activityJobs,
      inventory,
      attention,
    ] = await Promise.all([
      db.select({ total: count() }).from(user),
      db.select({ total: count() }).from(user).where(eq(user.banned, true)),
      db.select({ total: count() }).from(session).where(gt(session.updatedAt, twentyFourHoursAgo)),
      Promise.resolve(getAllIntegrations()),
      db.select().from(adminAuditLog).orderBy(desc(adminAuditLog.createdAt)).limit(10),
      listActivityJobs({ limit: 10, offset: 0 }),
      selfHosted ? readServiceInventory() : Promise.resolve(null),
      listAttention(),
    ]);

    const totalUsers = userRow?.total ?? 0;
    const bannedUsers = bannedRow?.total ?? 0;
    const activeSessions24h = activeSessionRow?.total ?? 0;

    // The host clears `enabled` for every integration it does not run, but the
    // operator's switch stays on. Count as the integration list does: one
    // whose code failed is switched on and unhealthy; one held back by safe
    // mode or an incompatible release is switched on and not unhealthy; one
    // whose extension is disabled is switched off.
    const codeFailed = (i: (typeof integrations)[number]) => i.loadState === "failed";
    const switchedOn = (i: (typeof integrations)[number]) =>
      i.loadState !== "disabled" && i.config?.enabled !== false;
    const totalIntegrations = integrations.length;
    const enabledIntegrations = integrations.filter(switchedOn).length;
    const running = integrations.filter((i) => i.enabled);
    const credentials = await listIntegrationCredentials(running);
    const unconfiguredIntegrations = running.filter((i) => {
      const statuses = requiredCredentials(i, credentials.get(i.id)?.credentials ?? []);
      return statuses.length > 0 && statuses.every((s) => s.source === "missing");
    }).length;
    const unhealthyIntegrations = integrations.filter((i) => {
      if (codeFailed(i)) return true;
      if (!i.enabled || !i.manifest.healthCheck) return false;
      const cached = getCachedHealthStatus(i.id);
      return cached?.status === "down";
    }).length;

    // Health and the unhealthy services come from the stored items, which the
    // operations sweep raises after sustained readings, so the overview, the
    // attention list and notifications agree.
    const unhealthyServices = attention.filter((item) =>
      item.key.startsWith(SERVICE_UNHEALTHY_PREFIX),
    ).length;

    return {
      systemHealth: attentionHealth(attention),
      users: {
        total: totalUsers,
        active24h: activeSessions24h,
        banned: bannedUsers,
      },
      integrations: {
        total: totalIntegrations,
        enabled: enabledIntegrations,
        unhealthy: unhealthyIntegrations,
        unconfigured: unconfiguredIntegrations,
      },
      services: selfHosted
        ? {
            running: inventory?.summary.running ?? 0,
            stopped: inventory?.summary.stopped ?? 0,
            unknown: inventory?.summary.unknown ?? 0,
            unhealthy: unhealthyServices,
          }
        : null,
      attention,
      recentActivity: recentAudit.map(adminAuditEntry),
      activeJobs: activityJobs.jobs,
    };
  });
}
