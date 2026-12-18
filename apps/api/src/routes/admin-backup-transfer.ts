import { ADMIN_BACKUP_DOWNLOAD_FRESH_SIGN_IN_LOCATION } from "@openmapx/core/api-contracts";
import type { FastifyInstance } from "fastify";
import { currentAuthDatabase } from "../account/auth-database";
import { hasFreshAssurance } from "../privacy/session-assurance";
import { BACKUP_RECIPIENT_GUIDANCE, backupExportRefusal } from "../services/backup-export";
import { readBackupInventory } from "../services/backup-status";
import { type OpenedBackupStream, openBackupStream } from "../services/backup-streams";
import { writeAuditLog } from "../utils/audit-log";
import { RateLimiter } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { sendAdminByteResponse } from "./admin-byte-response";
import { registerServiceAdminRoute } from "./admin-service-contract";

function openRefusal(error: unknown, name: string): { status: number; error: string } {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
    return { status: 404, error: `Backup not found: ${name}` };
  return {
    status: 503,
    error: `The encrypted backup download is unavailable. ${BACKUP_RECIPIENT_GUIDANCE}`,
  };
}

/** Cancel an export that cannot be sent, even when no bytes have been requested. */
async function discard(stream: OpenedBackupStream): Promise<void> {
  const signal = new AbortController().signal;
  await stream.read((body) => body.cancel(), signal).catch(() => undefined);
}

export async function adminBackupTransferRoute(app: FastifyInstance) {
  declareRouteAuth(app, "admin");
  app.addHook("onRequest", async (request) => {
    request.adminSession = await requireAdmin(request);
  });
  const limit = new RateLimiter({
    max: 12,
    windowMs: 60000,
    keyFn: (request) => getAdminSession(request).user.id,
  });
  app.addHook("onClose", async () => limit.destroy());

  registerServiceAdminRoute(
    app,
    "downloadAdminServiceBackup",
    async (request, reply) => {
      const admin = getAdminSession(request);
      if (admin.session.impersonatedBy)
        return reply.code(403).send({ error: "A real full administrator session is required" });
      const fresh = await hasFreshAssurance({
        sessionId: admin.session.id,
        userId: admin.user.id,
        mfaConfigured: admin.user.twoFactorEnabled === true,
      });
      // The browser follows a plain link here; it lands on the sign-in-again
      // page, which returns to the Backups page.
      if (!fresh)
        return reply
          .code(303)
          .header("location", ADMIN_BACKUP_DOWNLOAD_FRESH_SIGN_IN_LOCATION)
          .send();
      const { name } = request.params;
      const inventory = await readBackupInventory({ maxAgeMs: 0 }).catch(() => null);
      if (!inventory)
        return reply.code(503).send({
          error:
            "Cannot check backup recipients. Check the host backup directory and the timer for openmapx services recover-due.",
        });
      const unusable = backupExportRefusal(inventory.recipients, "nothing was downloaded");
      if (unusable !== null) return reply.code(409).send({ error: unusable });
      // A browser that leaves ends the encrypted stream.
      const controller = new AbortController();
      const aborted = () => {
        if (!reply.raw.writableFinished) controller.abort();
      };
      reply.raw.on("close", aborted);
      try {
        let stream: OpenedBackupStream;
        try {
          stream = await openBackupStream(name, controller.signal);
        } catch (error) {
          const refusal = openRefusal(error, name);
          return reply.code(refusal.status).send({ error: refusal.error });
        }
        try {
          // A failed audit insert must stop the transfer before any bytes leave.
          await currentAuthDatabase().transaction((tx) =>
            writeAuditLog(
              {
                actorId: admin.user.id,
                targetId: name,
                action: "backup.download",
                details: { name, encrypted: stream.encrypted },
                request,
              },
              tx,
            ),
          );
        } catch (error) {
          await discard(stream);
          throw error;
        }
        const headers = new Headers({
          "content-type": "application/octet-stream",
          "content-length": String(stream.contentLength),
          "content-disposition": `attachment; filename="${name}.omxbackup.age"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        try {
          await stream.read(
            (body) => sendAdminByteResponse(reply, { body, signal: controller.signal, headers }),
            controller.signal,
          );
        } catch {
          // Cancel the local encryption stream when the browser leaves.
          if (controller.signal.aborted) await discard(stream);
          // Before the headers went out the browser gets an answer; after
          // that only a cut connection tells it the file is incomplete.
          if (!reply.sent && !reply.raw.headersSent)
            return reply.code(503).send({ error: "The backup download is unavailable" });
          reply.raw.destroy();
        }
        return reply;
      } finally {
        reply.raw.off("close", aborted);
      }
    },
    { preHandler: limit.preHandler() },
  );
}
