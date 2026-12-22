import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import {
  type EmailDisclosure,
  type IntegrationsResponse,
  integrationMetadataPayloadSchema,
  integrationsResponseSchema,
} from "@openmapx/core/api-contracts";
import { type LoadedIntegration, toIntegrationMeta } from "@openmapx/integration-framework";
import { resolveLayerSelectorPreview } from "@openmapx/integration-framework/installer";
import { sharedStrings } from "@openmapx/integration-framework/strings";
import type { FastifyPluginAsync } from "fastify";
import { readIntegrationFile } from "../integration-files";
import { isSafeModeActive } from "../safe-mode";
import { hostedSourceAllowed, revalidateProviderAccess } from "../services/provider-access";
import { declareRouteAuth } from "../utils/route-auth";
import { toPublicStatus } from "./public-service-status";
import { runtimeMetadataJsonSchema } from "./runtime-metadata-schemas";

interface IntegrationsRouteOptions {
  getIntegrations?: () => LoadedIntegration[];
  getEmailDisclosure?: () => Promise<EmailDisclosure>;
}

/**
 * Every value the public metadata payload is derived from, compared by identity.
 * It must cover every field `toIntegrationMeta` reads (guarded by a test). The
 * integration host replaces these values (a reload builds new objects;
 * `setDataSources` assigns a new array; `registerDisclosure` appends, which the
 * count and element entries catch) and never mutates below them in place.
 */
function metadataInputs(
  enabled: readonly LoadedIntegration[],
  emailKey: string | null,
  safeMode: boolean,
  cloudAllowed: boolean,
): unknown[] {
  const key: unknown[] = [emailKey, safeMode, cloudAllowed, enabled.length];
  for (const integration of enabled) {
    const { manifest } = integration;
    const disclosures = integration.disclosures ?? [];
    key.push(
      integration.id,
      integration.enabled,
      integration.isBuiltIn,
      integration.strings,
      integration.files,
      manifest.name,
      manifest.description,
      manifest.domains,
      manifest.frontend,
      manifest.dataSources,
      manifest.healthCheck,
      disclosures.length,
      ...disclosures,
    );
  }
  return key;
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

export const integrationsRoute: FastifyPluginAsync<IntegrationsRouteOptions> = async (
  app,
  options,
) => {
  declareRouteAuth(app, "public");
  const warnedPreviewIds = new Set<string>();
  app.get<{ Params: { id: string } }>("/api/integrations/:id/preview", async (req, reply) => {
    const { getIntegration } = await import("../integration-host");
    const integration = getIntegration(req.params.id);
    if (!integration?.enabled) {
      return reply.status(404).send({ error: "Not found" });
    }

    let previewPath: string | null;
    try {
      previewPath = resolveLayerSelectorPreview(
        integration.directory,
        integration.manifest as Record<string, unknown>,
      );
    } catch (error) {
      if (!warnedPreviewIds.has(integration.id)) {
        warnedPreviewIds.add(integration.id);
        app.log.warn(
          { integrationId: integration.id, err: error },
          "Integration layer preview is unavailable",
        );
      }
      return reply.status(404).send({ error: "Not found" });
    }
    if (!previewPath) {
      return reply.status(404).send({ error: "Not found" });
    }

    const bytes = readIntegrationFile(
      integration.directory,
      relative(realpathSync(integration.directory), previewPath),
    );
    if (!bytes) {
      return reply.status(404).send({ error: "Not found" });
    }
    const etag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
    reply.header("Content-Type", "image/svg+xml; charset=utf-8");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cross-Origin-Resource-Policy", "cross-origin");
    reply.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'none'; connect-src 'none'; img-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    reply.header("Cache-Control", "public, max-age=0, must-revalidate");
    reply.header("ETag", etag);
    if (req.headers["if-none-match"] === etag) {
      return reply.status(304).send();
    }
    return reply.send(bytes);
  });

  // Public status reads are cache-only. Only the scheduler and admin sweep run checks.
  app.get(
    "/api/integrations/health",
    {
      schema: {
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["timestamp", "services"],
            properties: {
              timestamp: { type: "string", format: "date-time" },
              services: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["id", "name", "category", "status"],
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    category: { type: "string" },
                    status: { type: "string", enum: ["up", "down", "unconfigured"] },
                    responseTime: { type: "number" },
                  },
                },
              },
            },
          },
        },
      },
    },
    async () => {
      const { getCachedIntegrationHealthSnapshot } = await import("../services/integration-health");
      const getIntegrations =
        options.getIntegrations ?? (await import("../integration-host")).getAllIntegrations;
      const all = getIntegrations().filter((i) => i.enabled);
      const snapshot = getCachedIntegrationHealthSnapshot(all);
      return {
        timestamp: new Date(snapshot.updatedAt ?? Date.now()).toISOString(),
        services: snapshot.results.map(toPublicStatus),
      };
    },
  );

  // Per plugin instance, so routes registered with injected options never share it.
  let memo: { inputs: unknown[]; etag: string; body: IntegrationsResponse } | null = null;
  app.addSchema(runtimeMetadataJsonSchema(integrationsResponseSchema, "IntegrationsResponse"));
  app.get(
    "/api/integrations",
    {
      schema: {
        operationId: "getApiIntegrations",
        tags: ["runtime-metadata"],
        headers: {
          type: "object",
          properties: {
            "if-none-match": {
              type: "string",
              description:
                "An ETag validator, including weak validators, a comma-separated list, or *.",
            },
          },
        },
        response: {
          200: {
            $ref: "IntegrationsResponse#",
            type: "object",
            headers: { ETag: { type: "string" }, "Cache-Control": { type: "string" } },
          },
          304: {
            type: "null",
            description: "The public metadata has not changed; no response body.",
            headers: { ETag: { type: "string" }, "Cache-Control": { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      let email: EmailDisclosure | null = null;
      try {
        const getEmailDisclosure =
          options.getEmailDisclosure ?? (await import("../utils/email")).getEmailDisclosure;
        email = await getEmailDisclosure();
      } catch (err) {
        app.log.warn({ err }, "email disclosure unavailable; omitting from /api/integrations");
      }
      const getIntegrations =
        options.getIntegrations ?? (await import("../integration-host")).getAllIntegrations;
      // Approval can change independently of the integration generation.
      let cloudAllowed = false;
      if (
        getIntegrations().some(
          (integration) =>
            integration.enabled &&
            integration.id === "search-nlp" &&
            integration.disclosures?.some((d) => d.type === "ai-search" && d.cloudAvailable),
        )
      ) {
        await revalidateProviderAccess();
        cloudAllowed = hostedSourceAllowed("search-nlp-cloud", true);
      }
      // No await from here until the memo is stored: the inputs snapshot and the
      // payload built from it always belong to the same registry generation.
      const enabled = getIntegrations().filter((integration) => integration.enabled);
      const safeMode = isSafeModeActive();
      const inputs = metadataInputs(
        enabled,
        email === null ? null : JSON.stringify(email),
        safeMode,
        cloudAllowed,
      );
      if (memo === null || !sameInputs(memo.inputs, inputs)) {
        const disclosures = enabled
          .flatMap((integration) => integration.disclosures ?? [])
          .map((disclosure) =>
            disclosure.type === "ai-search" &&
            disclosure.integrationId === "search-nlp" &&
            !cloudAllowed
              ? {
                  ...disclosure,
                  aiActive: disclosure.localActive,
                  cloudActive: false,
                  cloudAvailable: false,
                  cloudConsentRequired: false,
                  cloudRequiresSignIn: false,
                  cloudProcessors: [],
                  cloudProviderLabels: [],
                }
              : disclosure,
          );
        if (email !== null) disclosures.push(email);
        const parsed = integrationMetadataPayloadSchema.safeParse({
          integrations: enabled.map(toIntegrationMeta),
          frameworkStrings: sharedStrings,
          disclosures,
          safeMode,
        });
        if (!parsed.success) throw new Error("Invalid integration metadata");
        const metadata = parsed.data;
        const revision = createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
        memo = { inputs, etag: `"${revision}"`, body: { revision, ...metadata } };
      }
      const { etag, body } = memo;
      reply.header("Cache-Control", "private, no-cache").header("ETag", etag);
      const raw = request.headers["if-none-match"];
      const validators = typeof raw === "string" ? raw.split(",") : (raw ?? []);
      if (
        validators.some((validator) => {
          const candidate = validator.trim();
          return candidate === "*" || candidate.replace(/^W\//, "") === etag;
        })
      )
        return reply.status(304).send();
      return body;
    },
  );
};
