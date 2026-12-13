import {
  adminIntegrationBindingDeleteSchema,
  adminIntegrationBindingSetSchema,
} from "@openmapx/core/api-contracts";
import { isPlatformOrderedCapability } from "@openmapx/core/utils/platform-endpoints";
import { desc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { db } from "../db";
import { integrationApplicationReceipt } from "../db/schema";
import { inspectIntegrationRuntime } from "../integration-host";
import { AdminJobFailure, JobObservationPending } from "../services/admin-job-failure";
import { withAdministrativeConfigurationRead } from "../services/administrative-configuration-writer";
import {
  createDirectAdminOpsKey,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import { IntegrationBindingConflict } from "../services/integration-application";
import { capturedBindingState } from "../services/integration-binding-state";
import {
  INTEGRATION_BINDING_NOT_APPLIED,
  IntegrationBindingNotApplied,
} from "../services/integration-settings-result";
import { jobRunner } from "../services/job-runner";
import { getServiceRegistry } from "../services/service-registry";
import { serviceActionLimit } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";

export async function registerCapabilityBindingRoutes(app: FastifyInstance): Promise<void> {
  await app.register(
    async (child) => {
      declareRouteAuth(child, "admin");
      child.addHook("onRequest", async (request) => {
        request.adminSession = await requireAdmin(request);
      });
      child.addHook("preValidation", async (request, reply) => {
        const schema =
          request.method === "POST"
            ? adminIntegrationBindingSetSchema
            : request.method === "DELETE"
              ? adminIntegrationBindingDeleteSchema
              : null;
        if (schema && !schema.safeParse(request.body).success)
          return reply.code(400).send({ error: "Invalid administration body" });
      });
      const guard = {
        beforeValidation: async (
          request: Parameters<typeof requireAdmin>[0],
          reply: Parameters<ReturnType<typeof serviceActionLimit.preHandler>>[1],
        ) => {
          await serviceActionLimit.preHandler()(request, reply);
        },
      };
      registerIntegrationAdminRoute(child, "listAdminIntegrationBindings", async (req) =>
        withAdministrativeConfigurationRead({}, async (read) => {
          const desired = capturedBindingState(read, req.params.integrationId),
            [last] = await db
              .select({ result: integrationApplicationReceipt.result })
              .from(integrationApplicationReceipt)
              .where(eq(integrationApplicationReceipt.integrationId, req.params.integrationId))
              .orderBy(desc(integrationApplicationReceipt.createdAt))
              .limit(1);
          return {
            bindings: Object.entries(desired.bindings).map(([capability, serviceId]) => ({
              capability,
              serviceId,
            })),
            revision: desired.revision,
            desiredRevision: desired.desiredRevision,
            runtime: inspectIntegrationRuntime(req.params.integrationId),
            lastApplication: last?.result ?? null,
          };
        }),
      );
      // The job validates the current integration and service after looking up
      // any saved request. A retry may arrive after the service was disabled.
      const apply = async (
        req: FastifyRequest & {
          params: { integrationId: string; capability: string };
          body: { expectedServiceId: string | null; expectedRevision: string; serviceId?: string };
        },
        actorId: string,
      ) => {
        if (req.body.serviceId !== undefined && isPlatformOrderedCapability(req.params.capability))
          throw new IntegrationBindingConflict("BINDING_PLATFORM_ORDERED");
        if (req.body.serviceId) {
          try {
            getServiceRegistry();
          } catch {
            throw new JobObservationPending("transport");
          }
        }
        return jobRunner.applyImmediateIntegrationBinding({
          actorId,
          operationKey: createDirectAdminOpsKey(
            actorId,
            parseDirectOpsIdempotency(req.headers["idempotency-key"]),
          ),
          input: { ...req.params, ...req.body, serviceId: req.body.serviceId ?? null },
          request: req,
        });
      };
      const errors = (
        error: unknown,
        reply: {
          code: (status: number) => { send: (body: { error: string; code?: string }) => unknown };
        },
      ) => {
        if (
          error instanceof IntegrationBindingConflict &&
          error.code === "BINDING_PLATFORM_ORDERED"
        )
          return reply.code(400).send({
            error:
              "The platform orders providers for this capability. Per-integration bindings are unavailable.",
            code: error.code,
          });
        if (error instanceof IntegrationBindingConflict)
          return reply
            .code(
              error.code === "BINDING_VERSION_CONFLICT" || error.code === "BINDING_SOURCE_CHANGED"
                ? 409
                : 400,
            )
            .send({ error: "Capability binding refused", code: error.code });
        if (error instanceof IntegrationBindingNotApplied)
          return reply.code(409).send({ error: INTEGRATION_BINDING_NOT_APPLIED });
        if (error instanceof AdminJobFailure && error.result.errorCode === "CONFLICT")
          return reply.code(409).send({ error: "Retained binding intent conflicts" });
        if (error instanceof JobObservationPending)
          return reply.code(503).send({
            error:
              "Binding saved or awaiting reconciliation; inspect its operation status before retrying",
          });
        throw error;
      };
      registerIntegrationAdminRoute(
        child,
        "setAdminIntegrationBinding",
        async (req, reply) => {
          try {
            return await apply(req, getAdminSession(req).user.id);
          } catch (error) {
            return errors(error, reply);
          }
        },
        guard,
      );
      registerIntegrationAdminRoute(
        child,
        "deleteAdminIntegrationBinding",
        async (req, reply) => {
          try {
            return await apply(req, getAdminSession(req).user.id);
          } catch (error) {
            return errors(error, reply);
          }
        },
        guard,
      );
    },
    { prefix: "/api" },
  );
}
