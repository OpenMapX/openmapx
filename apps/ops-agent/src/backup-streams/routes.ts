import { createHash, timingSafeEqual } from "node:crypto";
import { verifyBackupStreamCapability } from "@openmapx/core/ops";
import type { FastifyInstance } from "fastify";
import { registerOpsIngressRateLimit } from "../ingress-rate-limit";
import type { BackupStreams } from "./store";

/**
 * `GET /v1/backup-streams/:streamId`: the API's one read of a backup stream,
 * with the API token and the stream's capability. A stream that was read,
 * ended or expired answers 410.
 */
export function registerBackupStreamRoutes(
  app: FastifyInstance,
  options: {
    streams: BackupStreams;
    apiToken: string;
    /**
     * False while a handoff that may replace the agent is pending: a read
     * started then would be cut mid-body, so the stream stays unread instead.
     */
    admissionsOpen?: () => boolean;
  },
): void {
  registerOpsIngressRateLimit(app);
  app.register(async (scoped) => {
    scoped.addHook("onRequest", async (request, reply) => {
      const candidate = createHash("sha256")
        .update(request.headers.authorization ?? "")
        .digest();
      const expected = createHash("sha256").update(`Bearer ${options.apiToken}`).digest();
      if (!timingSafeEqual(candidate, expected))
        return reply.code(401).send({ error: "Backup stream authentication required" });
      try {
        const capability = verifyBackupStreamCapability(
          options.apiToken,
          String(request.headers["x-openmapx-backup-capability"] ?? ""),
        );
        if (capability.streamId !== (request.params as { streamId: string }).streamId)
          throw Error();
      } catch {
        return reply.code(403).send({ error: "Backup stream capability refused" });
      }
    });
    scoped.setErrorHandler((_error, _request, reply) => {
      if (reply.raw.headersSent) {
        reply.raw.destroy();
        return;
      }
      return reply.code(503).send({ error: "Backup stream unavailable" });
    });
    scoped.get(
      "/v1/backup-streams/:streamId",
      { config: { backupStreamBytes: true } },
      async (request, reply) => {
        if (options.admissionsOpen?.() === false)
          return reply.code(503).send({ error: "Backup stream admission is draining" });
        const stream = options.streams.take((request.params as { streamId: string }).streamId);
        if (!stream) return reply.code(410).send({ error: "Backup stream is no longer available" });
        reply.hijack();
        await stream.pipeTo(reply.raw);
      },
    );
  });
}
