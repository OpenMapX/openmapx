import { services } from "@openmapx/core/server";
import type { FastifyInstance } from "fastify";
import { AdminReauthenticationError } from "../account/admin-reauthentication";
import { AdminJobFailure } from "../services/admin-job-failure";
import {
  createDirectAdminOpsKey,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import { jobRunner } from "../services/job-runner";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../services/open-update-guard";
import {
  inspectPlatformConfiguration,
  previewPlatformConfiguration,
} from "../services/platform-configuration-view";
import { PlatformPreviewConflict } from "../services/platform-preview-store";
import { RateLimiter } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { adminReauthNonce } from "./admin-reauthentication";
import { registerServiceAdminRoute } from "./admin-service-contract";

export async function adminPlatformRoute(app: FastifyInstance) {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "private, no-store");
  });
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });
  const limits = new RateLimiter({
    max: 12,
    windowMs: 60000,
    keyFn: (req) => getAdminSession(req).user.id,
  });
  app.addHook("onClose", async () => limits.destroy());
  const failure = (error: unknown) =>
    error instanceof UpdateOpenConflict || error instanceof UpdateOpenUnknown
      ? { status: error.statusCode, error: error.message }
      : // Names the entry and the problem, never a key.
        error instanceof services.BackupRecipientsRefusal
        ? { status: 400, error: error.message }
        : error instanceof PlatformPreviewConflict ||
            error instanceof AdminReauthenticationError ||
            (error instanceof AdminJobFailure && error.result.errorCode === "CONFLICT")
          ? {
              status: 409,
              error: "Platform preview, source or authorization changed; create a new preview",
            }
          : {
              status: 503,
              error:
                "Platform configuration is unavailable; inspect Activity and host recovery guidance",
            };
  registerServiceAdminRoute(app, "getAdminPlatformConfiguration", async (_request, reply) => {
    try {
      return await inspectPlatformConfiguration();
    } catch (error) {
      const value = failure(error);
      return reply.code(value.status).send({ error: value.error });
    }
  });
  registerServiceAdminRoute(
    app,
    "previewAdminPlatformConfiguration",
    async (request, reply) => {
      const actor = getAdminSession(request);
      if (actor.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      try {
        return await previewPlatformConfiguration({
          ...request.body,
          actorId: actor.user.id,
          operationKey: createDirectAdminOpsKey(
            actor.user.id,
            parseDirectOpsIdempotency(request.headers["idempotency-key"]),
          ),
        });
      } catch (error) {
        const value = failure(error);
        return reply.code(value.status).send({ error: value.error });
      }
    },
    { preHandler: limits.preHandler() },
  );
  registerServiceAdminRoute(
    app,
    "applyAdminPlatformConfiguration",
    async (request, reply) => {
      const actor = getAdminSession(request);
      if (actor.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      const { domainProofToken, ...intent } = request.body;
      const nonce = adminReauthNonce(request.headers.cookie);
      if (domainProofToken && !nonce)
        return reply.code(409).send({ error: "Domain recovery proof required" });
      try {
        const accepted = await jobRunner.startPlatformConfiguration({
          ...intent,
          actorId: actor.user.id,
          operationKey: createDirectAdminOpsKey(
            actor.user.id,
            parseDirectOpsIdempotency(request.headers["idempotency-key"]),
          ),
          ...(domainProofToken && nonce
            ? { proof: { challengeId: domainProofToken, sessionId: actor.session.id, nonce } }
            : {}),
        });
        return reply.code(202).send(accepted);
      } catch (error) {
        const value = failure(error);
        return reply.code(value.status).send({ error: value.error });
      }
    },
    { preHandler: limits.preHandler() },
  );
}
