import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { apiKeyedDigest } from "../services/admin-job-digest";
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
import {
  lookupMaintenanceJob,
  MaintenanceRequestConflict,
} from "../services/retained-maintenance-job";
import { writeAuditLog } from "../utils/audit-log";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth.js";
import { registerServiceAdminRoute } from "./admin-service-contract";

// A stable plan digest can be confirmed more than once. Each preview issues
// one actor-bound request identity, usable for new work only before expiry.
function confirmationToken(
  actorId: string,
  digest: string,
  input: unknown,
  identity = `${Date.now() + 30 * 60_000}.${randomBytes(16).toString("hex")}`,
) {
  const signature = apiKeyedDigest("refresh-confirmation", { actorId, digest, input, identity });
  return `${identity}.${signature}`;
}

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
        ...(plan
          ? {
              update: {
                ...plan.update,
                confirmationToken: confirmationToken(
                  getAdminSession(req).user.id,
                  plan.update.digest,
                  req.body ?? {},
                ),
              },
            }
          : {}),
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
      const token = raw.confirmationToken;
      if (definition.id === "update") {
        delete raw.previewDigest;
        delete raw.confirmationToken;
      }
      const parsed = parseAdminOperationInput(definition, raw);
      if (!parsed.ok) {
        reply.status(400);
        return { error: parsed.error, issues: parsed.issues };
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
      const actorId = adminSession.user.id;
      let jobId: string;
      if (definition.id === "update") {
        try {
          if (!previewDigest || !token) throw new UpdateConflict(staleUpdate);
          const identity = token.slice(0, token.lastIndexOf("."));
          const expected = confirmationToken(actorId, previewDigest, raw, identity);
          if (!timingSafeEqual(Buffer.from(token), Buffer.from(expected)))
            throw new UpdateConflict(staleUpdate);
          const key = `refresh:${identity}`;
          const retained = await lookupMaintenanceJob(
            "data.operation.run",
            { ...payload },
            actorId,
            key,
          );
          if (retained) return { ok: true, jobId: retained };
          const expiresAt = Number(identity.split(".")[0]);
          if (Date.now() >= expiresAt) throw new UpdateConflict(staleUpdate);
          const { update } = await resolveUpdatePlan(definition.effect(parsed.input));
          if (update.digest !== previewDigest) throw new UpdateConflict(staleUpdate);
          if (!update.steps.length) throw new UpdateConflict("There is no source data to refresh.");
          jobId = await jobRunner.enqueueMaintenance(
            "data.operation.run",
            { ...payload },
            actorId,
            { key, expiresAt },
          );
        } catch (error) {
          if (!(error instanceof UpdateConflict || error instanceof MaintenanceRequestConflict))
            throw error;
          reply.status(409);
          return { error: error instanceof UpdateConflict ? error.message : staleUpdate };
        }
      } else {
        jobId = await jobRunner.enqueue("data.operation.run", { ...payload }, actorId);
      }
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
