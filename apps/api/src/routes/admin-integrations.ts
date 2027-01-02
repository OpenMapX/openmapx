import {
  type AdminIntegrationSummary,
  adminIntegrationJsonObjectSchema,
} from "@openmapx/core/api-contracts";
import { integrationEnvVarName, type LoadedIntegration } from "@openmapx/integration-framework";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  getAllIntegrations,
  getIntegration,
  inspectIntegrationRuntime,
  integrationConfigRefusal,
} from "../integration-host";
import {
  createDirectAdminOpsKey,
  DIRECT_OPS_IDEMPOTENCY_HEADER,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import { EXTENSION_SETTING_MANAGED_CODE, managedSettingsFor } from "../services/extension-settings";
import { getTimeline } from "../services/health-history";
import {
  getIntegrationDisplayName,
  inspectIntegrationCredentialView,
  latestIntegrationApplication,
  listIntegrationCredentials,
} from "../services/integration-credential-status";
import {
  executeAllIntegrationHealthChecks,
  executeIntegrationHealthCheck,
  getCachedHealthStatus,
  isIntegrationProbed,
  UNPROBED_MESSAGE,
} from "../services/integration-health";
import { integrationRecipients, recipientState, sentTo } from "../services/integration-recipients";
import {
  INTEGRATION_SETTINGS_NOT_ACTIVE,
  INTEGRATION_SETTINGS_NOT_APPLIED,
} from "../services/integration-settings-result";
import { jobRunner } from "../services/job-runner";
import { revalidateProviderAccess } from "../services/provider-access";
import { isSecretsConfigured } from "../services/secrets";
import { writeAuditLog } from "../utils/audit-log";
import {
  endpointSources,
  engineConfigurationError,
  requiredCredentials,
  resolveEngine,
} from "../utils/engine-endpoints";
import { maskSecretConfigValues } from "../utils/mask-config.js";
import { healthCheckSweepLimit } from "../utils/rate-limit";
import { getAdminSession } from "../utils/require-admin";
import { validateConfigBody } from "../utils/validate-config-body";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";

/**
 * The status the administration shows for an integration. Its code failing to
 * load outranks every health check result, which may be cached from before the
 * failure or come from a host check that never runs the code. An integration
 * held back by its disabled extension, or switched off by the operator, is
 * `disabled`. Safe mode and an incompatible release are neither a failure of
 * the integration nor the operator's switch: they have their own status. The
 * host switches every integration it does not run off at run time, so the
 * load state is checked before `enabled`.
 */
function integrationStatus(
  integration: Pick<LoadedIntegration, "id" | "enabled" | "loadState" | "manifest" | "config">,
  configured: boolean,
  health: { status: "up" | "down" | "unconfigured" } | null,
): AdminIntegrationSummary["status"] {
  if (integration.loadState === "failed") return "failed";
  if (integration.loadState === "disabled" || integration.config?.enabled === false)
    return "disabled";
  if (integration.loadState === "safe-mode") return "safe-mode";
  if (integration.loadState === "incompatible") return "incompatible";
  if (!integration.enabled) return "disabled";
  if (health?.status === "down") return "unhealthy";
  if (health?.status === "unconfigured" || !configured) return "unconfigured";
  if (isIntegrationProbed(integration) && !health) return "unconfigured";
  return "healthy";
}

function integrationConfigured(
  integration: LoadedIntegration,
  statuses: { key: string; source: string }[],
) {
  if (integration.isBuiltIn && integration.id === "routing-valhalla")
    return !!resolveEngine(integration, "valhalla");
  return requiredCredentials(integration, statuses).every((s) => s.source !== "missing");
}

/** Saves configuration (or the enabled switch) and activates it, or explains why not. */
async function applyIntegrationConfig(options: {
  integrationId: string;
  set: Record<string, unknown>;
  actorId: string;
  request: FastifyRequest;
}): Promise<
  | { ok: true; reload: { message: string; reloaded: number; enabled: number } }
  | { ok: false; error: string }
> {
  const settings = await jobRunner.applyImmediateIntegrationSettings({
    kind: "config",
    request: options.request,
    integrationId: options.integrationId,
    set: adminIntegrationJsonObjectSchema.parse(options.set),
    actorId: options.actorId,
    operationKey: createDirectAdminOpsKey(
      options.actorId,
      parseDirectOpsIdempotency(options.request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
    ),
  });
  if (settings.outcome === "applied") return { ok: true, reload: settings.reload };
  return {
    ok: false,
    error:
      settings.outcome === "saved"
        ? INTEGRATION_SETTINGS_NOT_ACTIVE
        : INTEGRATION_SETTINGS_NOT_APPLIED,
  };
}

export async function adminIntegrationsRoute(app: FastifyInstance): Promise<void> {
  registerIntegrationAdminRoute(app, "listAdminIntegrations", async () => {
    const all = getAllIntegrations();
    const credentials = await listIntegrationCredentials(all);
    return all.map((integration) => {
      const cached = integration.manifest.healthCheck
        ? getCachedHealthStatus(integration.id)
        : undefined;
      const statuses = credentials.get(integration.id)?.credentials ?? [];
      const configured = integrationConfigured(integration, statuses);
      const health = cached
        ? { status: cached.status, responseTime: cached.responseTime, error: cached.error }
        : null;
      return {
        id: integration.id,
        name: getIntegrationDisplayName(integration),
        description: integration.manifest.description,
        version: integration.manifest.version,
        domains: integration.manifest.domains,
        quality: integration.manifest.quality ?? "built-in",
        isBuiltIn: integration.isBuiltIn,
        loadState: integration.loadState,
        loadError: integration.loadError?.message ?? null,
        loadErrorPhase: integration.loadError?.phase ?? null,
        status: integrationStatus(integration, configured, health),
        enabled: integration.enabled,
        configured,
        hasHealthCheck: isIntegrationProbed(integration),
        health,
        dependencies: integration.manifest.dependencies ?? [],
        requires: integration.manifest.requires ?? [],
        infrastructure: integration.manifest.infrastructure ?? null,
        recipients: integrationRecipients(integration).map((source) => source.name),
      };
    });
  });

  // GET /admin/integrations/env-vars: bulk env-var catalogue used by the
  // /admin/integrations/bulk page so the operator can copy a complete list
  // of host overrides into infra/docker/.env without opening each
  // integration. Returned values are never the secret bodies, only field
  // names, present/missing flags, and non-secret defaults.
  registerIntegrationAdminRoute(app, "listAdminIntegrationEnvVars", async () => {
    const all = getAllIntegrations();
    const integrations = all
      .map((integration) => {
        const props = (integration.manifest.configSchema?.properties ?? {}) as Record<
          string,
          {
            title?: string;
            description?: string;
            default?: unknown;
            "x-openmapx-secret"?: boolean;
          }
        >;
        const envVars = Object.entries(props)
          .filter(([key]) => key !== "type" && key !== "properties" && key !== "enabled")
          .map(([key, def]) => {
            const name = integrationEnvVarName(integration.id, key);
            const secret = def?.["x-openmapx-secret"] === true;
            return {
              key,
              name,
              title: def?.title ?? key,
              description: def?.description,
              secret,
              present: !!process.env[name],
              defaultValue: secret ? undefined : (def?.default ?? undefined),
            };
          });
        return {
          id: integration.id,
          name: getIntegrationDisplayName(integration),
          enabled: integration.enabled,
          envVars,
        };
      })
      .filter((entry) => entry.envVars.length > 0);
    return { integrations };
  });

  registerIntegrationAdminRoute(app, "getAdminIntegration", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const cached = integration.manifest.healthCheck
      ? getCachedHealthStatus(integration.id)
      : undefined;
    const snapshot = await inspectIntegrationCredentialView(integration);

    const credentialStatus = snapshot.credentials;
    const resolvedConfig = maskSecretConfigValues(
      snapshot.resolved,
      integration.manifest.configSchema,
    );

    const dependencyStatus = (integration.manifest.dependencies ?? []).map((depId) => {
      const dep = getIntegration(depId);
      return { id: depId, loaded: !!dep, enabled: dep?.enabled ?? false };
    });

    const configured = integrationConfigured(integration, credentialStatus);
    const health = cached
      ? { status: cached.status, responseTime: cached.responseTime, error: cached.error }
      : null;

    const recipients = integrationRecipients(integration);
    await revalidateProviderAccess();
    return {
      id: integration.id,
      name: getIntegrationDisplayName(integration),
      description: integration.manifest.description,
      version: integration.manifest.version,
      author: integration.manifest.author,
      license: integration.manifest.license,
      documentation: integration.manifest.documentation,
      domains: integration.manifest.domains,
      quality: integration.manifest.quality ?? "built-in",
      isBuiltIn: integration.isBuiltIn,
      loadState: integration.loadState,
      loadError: integration.loadError?.message ?? null,
      loadErrorPhase: integration.loadError?.phase ?? null,
      status: integrationStatus(integration, configured, health),
      enabled: integration.enabled,
      configured,
      hasHealthCheck: isIntegrationProbed(integration),
      health,
      dependencies: integration.manifest.dependencies ?? [],
      requires: integration.manifest.requires ?? [],
      infrastructure: integration.manifest.infrastructure ?? null,
      recipients: recipients.map((source) => source.name),
      recipientDetails: recipients.map((source) => ({
        sourceId: source.sourceId,
        name: source.name,
        url: source.url,
        commercialUse: source.commercialUse,
        requests: source.requests === "fixed" ? ("fixed" as const) : ("query" as const),
        state: recipientState(integration, source),
        dataSent: sentTo(integration, source.sourceId),
      })),
      manifest: integration.manifest,
      endpointSources: endpointSources(integration),
      resolvedConfig,
      ownership: snapshot.ownership,
      configurationRevision: snapshot.revision,
      runtime: inspectIntegrationRuntime(integration.id),
      application: await latestIntegrationApplication(integration.id),
      dependencyStatus,
      credentialStatus,
      secretsConfigured: isSecretsConfigured(),
    };
  });

  registerIntegrationAdminRoute(app, "getAdminIntegrationHealth", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    if (!integration.manifest.healthCheck) {
      return { id: integration.id, status: "unconfigured", error: "No health check defined" };
    }

    const results = await executeIntegrationHealthCheck(integration);
    return results.length > 0
      ? results
      : [{ id: integration.id, status: "unconfigured", error: UNPROBED_MESSAGE }];
  });

  registerIntegrationAdminRoute(
    app,
    "runAdminIntegrationHealthChecks",
    async () => {
      const all = getAllIntegrations().filter((i) => i.enabled);
      const results = await executeAllIntegrationHealthChecks(all);
      return { timestamp: new Date().toISOString(), count: results.length, results };
    },
    { preHandler: [healthCheckSweepLimit.preHandler()] },
  );

  registerIntegrationAdminRoute(app, "reloadAdminIntegrations", async (request, _reply) => {
    const adminSession = getAdminSession(request);

    const jobId = await jobRunner.enqueue("integration.reload", {}, adminSession.user.id);

    await writeAuditLog({
      actorId: adminSession.user.id,
      action: "integration.reload_all",
      request,
    });

    return { ok: true, jobId };
  });

  // PATCH /admin/integrations/:id/config: update non-secret config fields
  registerIntegrationAdminRoute(app, "patchAdminIntegrationConfig", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const adminSession = getAdminSession(request);

    const keys = Object.keys(request.body ?? {});
    const managedKeys = await managedSettingsFor(`integration:${integration.id}`, keys);
    for (const key of keys) {
      const managed = managedKeys.get(key);
      if (managed)
        return reply.status(409).send({ code: EXTENSION_SETTING_MANAGED_CODE, ...managed });
    }

    // Same JSON-Schema-shaped validator the service config endpoint uses;
    // rejects unknown keys, secret fields (must go through the credentials
    // API), the `enabled` switch (use enable/disable endpoints), and
    // mismatched primitive types.
    const { updates, errors } = validateConfigBody(
      request.body,
      integration.manifest.configSchema as Record<string, unknown> | undefined,
    );
    if (errors.length > 0) {
      return reply.status(400).send({ error: "Invalid configuration", errors });
    }
    if (Object.keys(updates).length === 0) {
      return reply.status(400).send({ error: "No valid fields to update" });
    }
    const refusal =
      engineConfigurationError(integration, updates) ??
      (await integrationConfigRefusal(integration, updates));
    if (refusal !== null) {
      return reply.status(400).send({ error: "Invalid configuration", errors: [refusal] });
    }

    const applied = await applyIntegrationConfig({
      integrationId: integration.id,
      set: updates,
      actorId: adminSession.user.id,
      request,
    });
    if (!applied.ok) return reply.status(409).send({ error: applied.error });

    return { ok: true, updated: Object.keys(updates), ...applied.reload };
  });

  // POST /admin/integrations/:id/enable
  registerIntegrationAdminRoute(app, "enableAdminIntegration", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const adminSession = getAdminSession(request);

    const applied = await applyIntegrationConfig({
      integrationId: integration.id,
      set: { enabled: true },
      actorId: adminSession.user.id,
      request,
    });
    if (!applied.ok) return reply.status(409).send({ error: applied.error });

    return { ok: true, ...applied.reload };
  });

  // POST /admin/integrations/:id/disable
  registerIntegrationAdminRoute(app, "disableAdminIntegration", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const adminSession = getAdminSession(request);

    const applied = await applyIntegrationConfig({
      integrationId: integration.id,
      set: { enabled: false },
      actorId: adminSession.user.id,
      request,
    });
    if (!applied.ok) return reply.status(409).send({ error: applied.error });

    return { ok: true, ...applied.reload };
  });

  registerIntegrationAdminRoute(app, "reloadAdminIntegration", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const adminSession = getAdminSession(request);

    const jobId = await jobRunner.enqueue(
      "integration.reload",
      { integrationId: integration.id },
      adminSession.user.id,
    );

    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: integration.id,
      action: "integration.reload",
      request,
    });

    return { ok: true, jobId };
  });

  // GET /admin/integrations/:id/health/history: health timeline for an integration
  registerIntegrationAdminRoute(app, "getAdminIntegrationHealthHistory", async (request, reply) => {
    const integration = getIntegration(request.params.id);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const hours = request.query.hours;
    const timeline = await getTimeline(integration.id, hours);
    return {
      integrationId: integration.id,
      hours,
      timeline: timeline.map((row) => ({
        ...row,
        hour: new Date(
          /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(row.hour)
            ? `${row.hour.replace(" ", "T")}Z`
            : row.hour,
        ).toISOString(),
      })),
    };
  });
}
