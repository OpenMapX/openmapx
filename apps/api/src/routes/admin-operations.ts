import type { FastifyInstance } from "fastify";
import type { DataOperationJobPayload } from "../services/admin-job-handlers";
import {
  describeAdminOperationCatalog,
  getAdminOperation,
  parseAdminOperationInput,
} from "../services/admin-operation-catalog";
import {
  resolveUpdatePlan,
  staleUpdate,
  UpdateConflict,
  updateLines,
} from "../services/admin-update-plan";
import { jobRunner } from "../services/job-runner";
import { writeAuditLog } from "../utils/audit-log";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth.js";
import { registerServiceAdminRoute } from "./admin-service-contract";

/**
 * Catalog-driven data operations. The browser renders forms from the served
 * contract, previews the validated effect, and queues a job. Validation for
 * every path comes from the same catalog entry the job handler executes.
 */
export async function adminOperationsRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");

  app.addHook("onRequest", async (request, _reply) => {
    request.adminSession = await requireAdmin(request);
  });

  registerServiceAdminRoute(app, "listAdminOperations", async () => ({
    operations: describeAdminOperationCatalog(),
  }));

  registerServiceAdminRoute(
    app,
    "previewAdminOperation",
    async (req, reply) => {
      const definition = getAdminOperation(req.params.id);
      if (!definition) {
        reply.status(404);
        return { error: "Unknown operation" };
      }
      const parsed = parseAdminOperationInput(definition, req.body);
      if (!parsed.ok) {
        reply.status(400);
        return { error: parsed.error, issues: parsed.issues };
      }
      const operation = definition.effect(parsed.input);
      let plan: Awaited<ReturnType<typeof resolveUpdatePlan>> | undefined;
      if (operation.kind === "update") {
        try {
          plan = await resolveUpdatePlan(operation);
        } catch (error) {
          if (!(error instanceof UpdateConflict)) throw error;
          reply.status(409);
          return { error: error.message };
        }
      }
      return {
        ok: true,
        input: parsed.input,
        preview: plan
          ? updateLines(plan, operation.failFast)
          : (definition.preview?.(parsed.input) ?? []),
        ...(plan ? { update: plan.update } : {}),
        risk: definition.risk,
        ...(definition.confirmation ? { confirmation: definition.confirmation } : {}),
      };
    },
    {
      beforeValidation: async (req, reply) => {
        if (!getAdminOperation((req.params as { id: string }).id))
          return reply.code(404).send({ error: "Unknown operation" });
      },
    },
  );

  registerServiceAdminRoute(
    app,
    "runAdminOperation",
    async (req, reply) => {
      const definition = getAdminOperation(req.params.id);
      if (!definition) {
        reply.status(404);
        return { error: "Unknown operation" };
      }
      const raw = { ...req.body };
      const previewDigest = raw.previewDigest;
      if (definition.id === "update") delete raw.previewDigest;
      const parsed = parseAdminOperationInput(definition, raw);
      if (!parsed.ok) {
        reply.status(400);
        return { error: parsed.error, issues: parsed.issues };
      }

      if (definition.id === "update") {
        try {
          if (!previewDigest) throw new UpdateConflict(staleUpdate);
          const { update } = await resolveUpdatePlan(definition.effect(parsed.input));
          if (update.digest !== previewDigest) throw new UpdateConflict(staleUpdate);
          if (!update.steps.length) throw new UpdateConflict("There is no source data to refresh.");
        } catch (error) {
          if (!(error instanceof UpdateConflict)) throw error;
          reply.status(409);
          return { error: error.message };
        }
      }
      const adminSession = getAdminSession(req);
      const payload: DataOperationJobPayload = {
        operation: definition.id,
        version: definition.version,
        // Keep validated RAW JSON: execution parses/transforms it once again at
        // its own trust boundary (e.g. countries text -> typed countryCodes).
        input: raw,
        ...(previewDigest ? { previewDigest } : {}),
      };
      const jobId = await jobRunner.enqueue(
        "data.operation.run",
        { ...payload },
        adminSession.user.id,
      );
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: definition.id,
        action: "data.operation.run",
        details: definition.audit ? definition.audit(parsed.input) : parsed.input,
        request: req,
      });
      return { ok: true, jobId };
    },
    {
      beforeValidation: async (req, reply) => {
        if (!getAdminOperation((req.params as { id: string }).id))
          return reply.code(404).send({ error: "Unknown operation" });
      },
    },
  );
}
