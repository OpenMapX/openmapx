import type { FastifyInstance } from "fastify";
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
import { EXTENSION_SETTING_MANAGED_CODE, managedSettingFor } from "../services/extension-settings";
import {
  computeCredentialStatus,
  getIntegrationDisplayName,
  inspectIntegrationCredentialView,
  latestIntegrationApplication,
} from "../services/integration-credential-status";
import { executeIntegrationHealthCheck, UNPROBED_MESSAGE } from "../services/integration-health";
import { INTEGRATION_SETTINGS_NOT_APPLIED } from "../services/integration-settings-result";
import { jobRunner } from "../services/job-runner";
import { isSecretsConfigured, listSecrets, secretsKeyProblem } from "../services/secrets";
import { requiredCredentials, validAuthorization } from "../utils/engine-endpoints";
import { getAdminSession } from "../utils/require-admin";
import { getSecretFields } from "../utils/validate-config-body";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";

export async function adminIntegrationCredentialsRoute(app: FastifyInstance): Promise<void> {
  // GET /admin/credentials — consolidated view across all integrations
  registerIntegrationAdminRoute(app, "listAdminCredentials", async () => {
    const result = await Promise.all(
      getAllIntegrations()
        .filter((i) => getSecretFields(i.manifest.configSchema).length > 0)
        .map(async (i) => {
          const [statuses, vault] = await Promise.all([
            computeCredentialStatus(i),
            listSecrets(i.id),
          ]);
          return {
            integrationId: i.id,
            name: getIntegrationDisplayName(i),
            enabled: i.enabled,
            secretFields: statuses.length,
            vaultStored: vault.length,
            missingCredentials: requiredCredentials(i, statuses).filter(
              (s) => s.source === "missing",
            ).length,
          };
        }),
    );

    return { credentials: result, secretsConfigured: isSecretsConfigured() };
  });

  // GET /admin/credentials/:integrationId
  registerIntegrationAdminRoute(app, "getAdminIntegrationCredentials", async (request, reply) => {
    const integration = getIntegration(request.params.integrationId);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const view = await inspectIntegrationCredentialView(integration);
    const credentialStatus = view.credentials;
    const application = await latestIntegrationApplication(integration.id);
    return {
      integrationId: integration.id,
      name: getIntegrationDisplayName(integration),
      credentials: credentialStatus,
      configurationRevision: view.revision,
      runtime: inspectIntegrationRuntime(integration.id),
      application,
      secretsConfigured: isSecretsConfigured(),
    };
  });

  // PUT /admin/credentials/:integrationId/:key — set or rotate a secret
  registerIntegrationAdminRoute(app, "setAdminIntegrationCredential", async (request, reply) => {
    const { integrationId, key } = request.params;
    const integration = getIntegration(integrationId);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const managed = await managedSettingFor(`integration:${integrationId}`, key);
    if (managed)
      return reply.status(409).send({ code: EXTENSION_SETTING_MANAGED_CODE, ...managed });

    const adminSession = getAdminSession(request);

    const { value } = request.body ?? {};
    if (typeof value !== "string" || value.trim() === "") {
      return reply.status(400).send({ error: "value must be a non-empty string" });
    }

    if (integration.isBuiltIn && key === "endpointAuthorization" && !validAuthorization(value))
      return reply.status(400).send({ error: "Invalid Endpoint authorization header" });
    const keyProblem = secretsKeyProblem();
    if (keyProblem) {
      return reply.status(503).send({
        error: "Secrets vault not configured",
        hint: keyProblem,
      });
    }

    // Validate the key exists in configSchema as a secret field
    const secretFields = getSecretFields(integration.manifest.configSchema);
    const isKnownSecret = secretFields.some((f) => f.key === key);
    if (!isKnownSecret) {
      return reply.status(400).send({
        error: `"${key}" is not a declared secret field for this integration`,
      });
    }
    const refusal = await integrationConfigRefusal(integration, { [key]: value });
    if (refusal !== null) return reply.status(400).send({ error: refusal });

    const settings = await jobRunner.applyImmediateIntegrationSettings({
      kind: "credential",
      request,
      integrationId,
      key,
      action: "set",
      value,
      expectedRevision: request.body.expectedRevision,
      actorId: adminSession.user.id,
      operationKey: createDirectAdminOpsKey(
        adminSession.user.id,
        parseDirectOpsIdempotency(request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      ),
    });
    if (settings.outcome === "not_applied")
      return reply.status(409).send({ error: INTEGRATION_SETTINGS_NOT_APPLIED });
    return settings.application;
  });

  // DELETE /admin/credentials/:integrationId/:key
  registerIntegrationAdminRoute(app, "deleteAdminIntegrationCredential", async (request, reply) => {
    const { integrationId, key } = request.params;
    const integration = getIntegration(integrationId);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    const managed = await managedSettingFor(`integration:${integrationId}`, key);
    if (managed)
      return reply.status(409).send({ code: EXTENSION_SETTING_MANAGED_CODE, ...managed });

    const adminSession = getAdminSession(request);

    const settings = await jobRunner.applyImmediateIntegrationSettings({
      kind: "credential",
      request,
      integrationId,
      key,
      action: "delete",
      expectedRevision: request.body.expectedRevision,
      actorId: adminSession.user.id,
      operationKey: createDirectAdminOpsKey(
        adminSession.user.id,
        parseDirectOpsIdempotency(request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      ),
    });
    if (settings.outcome === "not_applied")
      return reply.status(409).send({ error: INTEGRATION_SETTINGS_NOT_APPLIED });
    return settings.application;
  });

  // POST /admin/credentials/:integrationId/test — test credentials via health check
  registerIntegrationAdminRoute(app, "testAdminIntegrationCredentials", async (request, reply) => {
    const { integrationId } = request.params;
    const integration = getIntegration(integrationId);
    if (!integration) return reply.status(404).send({ error: "Integration not found" });

    if (!integration.manifest.healthCheck) {
      return reply.status(400).send({
        error: "This integration has no health check to validate credentials against",
      });
    }

    const results = await executeIntegrationHealthCheck(integration);
    const [primary] = results;
    if (primary === undefined) {
      return reply.status(400).send({ error: UNPROBED_MESSAGE });
    }

    const passed = results.every((r) => r.status === "up");
    return {
      ok: passed,
      integrationId,
      key: (request.body as { key?: string })?.key ?? null,
      status: passed ? "up" : primary.status,
      responseTime: primary.responseTime,
      error: results.find((r) => r.error)?.error ?? null,
    };
  });
}
