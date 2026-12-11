import type { FastifyInstance } from "fastify";
import { acknowledgeAttention, listAttention } from "../services/attention";
import { sendTestNotification } from "../services/attention-notifications";
import { writeAuditLog } from "../utils/audit-log";
import { attentionTestNotificationLimit } from "../utils/rate-limit";
import { getAdminSession } from "../utils/require-admin";
import { registerIntegrationAdminRoute } from "./admin-integration-contract";

export async function adminAttentionRoute(app: FastifyInstance): Promise<void> {
  registerIntegrationAdminRoute(app, "listAdminAttention", async () => ({
    items: await listAttention(),
  }));

  registerIntegrationAdminRoute(app, "acknowledgeAdminAttention", async (request, reply) => {
    const { key } = request.params;
    if (!(await acknowledgeAttention(key)))
      return reply.code(404).send({ error: "Attention item not found" });
    await writeAuditLog({
      action: "attention.acknowledge",
      targetId: key,
      actorId: getAdminSession(request).user.id,
      request,
    });
    return reply.code(204).send();
  });

  // Only per-channel outcomes are answered and audited: no URL, receiver status or body.
  registerIntegrationAdminRoute(
    app,
    "testAdminAttentionNotification",
    async (request) => {
      const outcomes = await sendTestNotification();
      await writeAuditLog({
        action: "attention.test_notification.send",
        actorId: getAdminSession(request).user.id,
        details: { email: outcomes.email, webhook: outcomes.webhook },
        request,
      });
      return outcomes;
    },
    { preHandler: [attentionTestNotificationLimit.preHandler()] },
  );
}
