import { getOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import type { FastifyInstance } from "fastify";
import { getAllIntegrations } from "../integration-host";
import { appLogger, listStoredAppLogs } from "../services/app-logger";
import { cacheInvalidation } from "../services/cache-invalidation";
import {
  invalidateDataUsePolicy,
  providerSettingsPreview,
  refreshDataUsePolicy,
} from "../services/data-use-policy";
import { configuredBindings } from "../services/installed-remote";
import {
  didOsmQuerySettingsReadFail,
  withOsmQuerySettingsWrite,
} from "../services/osm-query-engine-state";
import { satelliteIdentity } from "../services/provider-policy";
import { changeCredential, credentialStates } from "../services/remote-binding-credentials";
import { remoteFailure } from "../services/remote-sessions";
import { assertSecretsConfigured } from "../services/secrets";
import {
  isSecretSetting,
  isSetInEnvironment,
  matchesDeclaredType,
  resolveSetting,
  SETTING_DEFS,
  SecretSettingUnreadableError,
  saveSystemSettings,
  settingsView,
} from "../services/settings";
import { writeAuditLog } from "../utils/audit-log";
import {
  loadEmailConfig,
  mailConfigured,
  mailFailureReason,
  sendViaEmailLabs,
  sendViaLettermint,
  sendViaSmtp,
  smtpFailure,
} from "../utils/email";
import { invalidateMapSettings } from "../utils/map-settings";
import { emailTestLimit } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerServiceAdminRoute } from "./admin-service-contract";

// Show when the saved permission differs from the live client setting.
async function adminSettingsView() {
  const groups = await settingsView(undefined, { mailConfigured });
  const settings = groups.flatMap((group) => group.settings);
  const satelliteKey = settings.some(
    (s) => s.key === "maptiler.apiKey" && s.value === "***" && !s.unreadable,
  )
    ? await resolveSetting("maptiler.apiKey")
    : "";
  const operations = settings.find((s) => s.key === "dataUse.remoteBindings");
  const definitions = configuredBindings(operations?.value, getAllIntegrations());
  const states = await credentialStates(definitions.values());
  if (operations && definitions.size) {
    operations.remoteCredentials = Array.from(definitions).flatMap(([owner, binding]) => {
      const { spec, bindingKey, base } = binding;
      if (spec.schemaVersion !== 2) return [];
      const state = states.get(bindingKey);
      return [
        {
          bindingKey,
          extensionId: spec.extensionId,
          integrationId: spec.integrationId,
          version: spec.version,
          base,
          privateAddresses: spec.privateAddresses,
          operations: spec.operations.map((op) => {
            const fields = Object.keys(op.query);
            return `${op.purpose} GET ${op.path}${fields.length ? " (" + fields.join(", ") + ")" : ""}`;
          }),
          generation: state?.generation ?? null,
          unreadable: state?.unreadable ?? false,
          failure: remoteFailure(owner, bindingKey, state?.generation),
        },
      ];
    });
  }
  const preview = providerSettingsPreview(
    Object.fromEntries(settings.map((s) => [s.key, s.value])),
    typeof satelliteKey === "string" && satelliteKey.trim()
      ? satelliteIdentity(satelliteKey.trim()).approval
      : undefined,
    states,
  );
  for (const setting of settings) {
    if (setting.key === "dataUse.approvedSources") {
      setting.options = preview.sources;
      setting.value = preview.approved.join(",");
      setting.providerChoices = preview.choices;
    }
    if (setting.key === "dataUse.localQueriesOnly") setting.options = preview.recipients;
  }
  const permission = groups
    .flatMap((group) => group.settings)
    .find((setting) => setting.key === "osmQuery.allowPublicOverpass");
  if (permission?.value === true && !getOsmQueryEngineState().allowPublicOverpass) {
    permission.dispatchSuspended = true;
    if (didOsmQuerySettingsReadFail()) permission.dispatchReadFailed = true;
  }
  return groups;
}

export async function adminSettingsRoute(app: FastifyInstance) {
  declareRouteAuth(app, "admin");

  app.addHook("onRequest", async (request, _reply) => {
    request.adminSession = await requireAdmin(request);
  });

  async function updateCredential(
    request: import("fastify").FastifyRequest,
    bindingKey: string,
    generation: string | null,
    token?: string,
  ) {
    const changed = await changeCredential(bindingKey, generation, token, (raw) =>
      configuredBindings(raw, getAllIntegrations()).values(),
    );
    if (!changed) return false;
    invalidateDataUsePolicy();
    await refreshDataUsePolicy();
    await cacheInvalidation.settingsChanged();
    await writeAuditLog({
      actorId: getAdminSession(request).user.id,
      targetId: "system",
      action: "setting.update",
      details: {
        keys: ["dataUse.remoteBindings"],
        bindingKey,
        operation: token === undefined ? "delete" : "set",
      },
      request,
    });
    return true;
  }
  registerServiceAdminRoute(app, "putAdminRemoteCredential", async (request, reply) => {
    if (
      !(await updateCredential(
        request,
        request.params.bindingKey,
        request.body.generation,
        request.body.token,
      ))
    )
      return reply.code(409).send({ error: "Review the current endpoint and credential status." });
    return { ok: true };
  });
  registerServiceAdminRoute(app, "deleteAdminRemoteCredential", async (request, reply) => {
    if (!(await updateCredential(request, request.params.bindingKey, request.query.generation)))
      return reply.code(409).send({ error: "Review the current endpoint and credential status." });
    return { ok: true };
  });

  registerServiceAdminRoute(app, "getAdminSettings", async () => {
    const groups = await adminSettingsView();
    return { groups };
  });

  registerServiceAdminRoute(app, "updateAdminSettings", async (request, reply) => {
    const adminSession = getAdminSession(request);
    const updates = request.body;

    // The environment's value wins, and a setting only it sets is never stored.
    const allowedKeys = new Set(
      SETTING_DEFS.filter((d) => !d.envOnly && !isSetInEnvironment(d)).map((d) => d.key),
    );

    const defsByKey = new Map(SETTING_DEFS.map((d) => [d.key, d]));
    const toWrite: Array<{ key: string; value: unknown }> = [];
    const rejected: string[] = [];
    for (const [key, value] of Object.entries(updates)) {
      if (!allowedKeys.has(key)) continue;
      const def = defsByKey.get(key);
      // A redacted secret is a preservation marker, never a replacement credential.
      if (def?.secret && value === "***") continue;
      if (!def || !matchesDeclaredType(def, value)) {
        rejected.push(key);
        continue;
      }
      toWrite.push({ key, value });
    }
    if (rejected.length > 0) {
      return reply.status(400).send({
        error: `Value type does not match the setting definition: ${rejected.join(", ")}`,
      });
    }
    if (toWrite.some((item) => item.key === "dataUse.localQueriesOnly" && item.value === false)) {
      const settings = (await adminSettingsView()).flatMap((group) => group.settings);
      const gate = settings.find((s) => s.key === "dataUse.localQueriesOnly");
      if (
        gate?.value !== false &&
        (toWrite.length !== 1 ||
          !gate?.options ||
          JSON.stringify(updates["confirmHostedRecipients"]) !== JSON.stringify(gate.options))
      ) {
        return reply
          .status(400)
          .send({ error: "Review the current hosted sources and confirm the change separately." });
      }
    }
    const bindings = toWrite.find((item) => item.key === "dataUse.remoteBindings")?.value;
    if (
      Array.isArray(bindings) &&
      bindings.length &&
      configuredBindings(bindings, getAllIntegrations()).size !== bindings.length
    )
      return reply.status(400).send({
        error:
          "Review the installed extension version and its HTTPS URL and network policy before saving remote operations.",
      });
    const grant = toWrite.find((item) => item.key === "dataUse.approvedSources");
    if (grant && grant.value !== "") {
      const current =
        (await adminSettingsView())
          .flatMap((group) => group.settings)
          .find((s) => s.key === grant.key)?.providerChoices ?? [];
      const codes = new Set(current.map((c) => c.code));
      if (
        String(grant.value)
          .split(",")
          .some((entry) => !codes.has(entry.trim()))
      ) {
        return reply
          .status(400)
          .send({ error: "Review the current provider configuration before approving it." });
      }
    }
    // Secret settings are stored encrypted; without a usable key none is saved.
    if (toWrite.some(({ key, value }) => isSecretSetting(key) && value !== "")) {
      try {
        assertSecretsConfigured();
      } catch (error) {
        return reply.status(400).send({ error: (error as Error).message });
      }
    }

    await withOsmQuerySettingsWrite(
      toWrite.map(({ key }) => key),
      async () => {
        await saveSystemSettings(toWrite, adminSession.user.id);
        // Apply restrictions before the OSM settings reload can wait on another read.
        invalidateMapSettings();
        invalidateDataUsePolicy(toWrite);
      },
      (error) =>
        request.log.warn({ err: error }, "OSM query settings could not be reloaded after saving"),
    );
    await refreshDataUsePolicy();
    await cacheInvalidation.settingsChanged();

    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: "system",
      action: "setting.update",
      details: { keys: toWrite.map((t) => t.key) },
      request,
    });

    const groups = await adminSettingsView();
    return {
      ok: true,
      groups,
      ...(toWrite.some((v) => defsByKey.get(v.key)?.group === "auth")
        ? { authPolicyApplication: "pending" as const }
        : {}),
    };
  });

  registerServiceAdminRoute(
    app,
    "sendAdminTestEmail",
    async (request, reply) => {
      const adminSession = getAdminSession(request);

      let config: Awaited<ReturnType<typeof loadEmailConfig>>;
      try {
        config = await loadEmailConfig();
      } catch (error) {
        // A stored credential the current secrets key cannot open: say so.
        if (error instanceof SecretSettingUnreadableError) {
          return reply.status(400).send({ error: error.message });
        }
        throw error;
      }

      // Validate the active provider has the inputs it needs before
      // attempting to send. Errors here become 400s so the operator gets
      // an actionable message in the admin UI.
      if (config.provider === "smtp" && !config.smtp.host) {
        return reply.status(400).send({ error: "SMTP host is not configured" });
      }
      if (!config.from) {
        return reply.status(400).send({ error: "From address is not configured" });
      }

      const recipientEmail = adminSession.user.email;
      if (!recipientEmail) {
        return reply.status(400).send({ error: "Your account has no email address" });
      }

      const subject = "[OpenMapX] Test Email";
      const sentAt = new Date().toISOString();
      const text = `This is a test email from OpenMapX.\n\nIf you received this, your ${config.provider} settings are configured correctly.\n\nSent at: ${sentAt}`;
      const html = `<p>This is a test email from <strong>OpenMapX</strong>.</p><p>If you received this, your ${config.provider} settings are configured correctly.</p><p><small>Sent at: ${sentAt}</small></p>`;

      try {
        switch (config.provider) {
          case "emaillabs":
            await sendViaEmailLabs({ to: recipientEmail, subject, text, html }, config);
            break;
          case "lettermint":
            await sendViaLettermint({ to: recipientEmail, subject, text, html }, config);
            break;
          case "smtp":
            await sendViaSmtp({ to: recipientEmail, subject, text, html }, config);
            break;
        }
      } catch (err) {
        await writeAuditLog({
          actorId: adminSession.user.id,
          targetId: "email",
          action: "setting.test_email.send",
          details: {
            recipient: recipientEmail,
            provider: config.provider,
            status: "failed",
            // The record is kept, so a refusal goes in without the mail server's own words.
            error: mailFailureReason(smtpFailure(err), config),
          },
          request,
        });

        return reply.status(500).send({
          error: "Failed to send test email",
          details: mailFailureReason(err, config),
        });
      }

      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: "email",
        action: "setting.test_email.send",
        details: { recipient: recipientEmail, provider: config.provider, status: "sent" },
        request,
      });

      return {
        ok: true,
        message: `Test email sent to ${recipientEmail} via ${config.provider}`,
      };
    },
    { preHandler: [emailTestLimit.preHandler()] },
  );

  registerServiceAdminRoute(app, "listAdminLogs", async (request, reply) => {
    const { store, level, source, search, since, limit = "100", offset = "0" } = request.query;
    const filters = {
      level,
      source,
      search,
      since: since ? Number(since) : undefined,
      limit: Math.min(Number(limit), 500),
      offset: Number(offset),
    };
    if (filters.since !== undefined && Number.isNaN(new Date(filters.since).getTime())) {
      return reply
        .status(400)
        .send({ error: "The since timestamp is outside the valid date range" });
    }
    if (store === "stored") return listStoredAppLogs(filters);
    const result = appLogger.getEntries(filters);
    return { ...result, sources: appLogger.getSources() };
  });
}
