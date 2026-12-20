import { registry } from "@integrations/transit-dynamic-registry/registry";
import {
  MOBILE_PROTOCOL_HEADER,
  MOBILE_PROTOCOL_MAX,
  MOBILE_PROTOCOL_UNSUPPORTED,
} from "@openmapx/core/api-contracts";
import { listIdSchemeViews } from "@openmapx/place-ids";
import type { FastifyPluginAsync } from "fastify";
import { requireAuth } from "../utils/require-auth.js";

/**
 * Small process-level endpoints that belong to no feature area: the health
 * probe Docker and Traefik poll, and two registry dumps used for debugging.
 *
 * They live in a plugin rather than inline on the server instance so that every
 * route the API serves is reachable through `registerCoreRoutes` — the OpenAPI
 * generator mounts that same function, and a route registered directly on the
 * server object would be invisible to it.
 */
export const metaRoute: FastifyPluginAsync = async (fastify) => {
  const protocolHeader = MOBILE_PROTOCOL_HEADER.toLowerCase();
  fastify.get(
    "/health",
    {
      config: { auth: "public" },
      schema: {
        headers: { type: "object", properties: { [protocolHeader]: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["status"],
            properties: {
              status: { type: "string", const: "ok" },
              mobileProtocol: {
                type: "integer",
                description:
                  "Accepted mobile protocol. Omitted for requests without the protocol header.",
              },
            },
          },
          426: {
            type: "object",
            required: ["error", "code"],
            properties: {
              error: { type: "string" },
              code: { type: "string", const: MOBILE_PROTOCOL_UNSUPPORTED },
            },
          },
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      // The global protocol hook has already refused unsupported versions.
      return request.headers[protocolHeader] === undefined
        ? { status: "ok" }
        : { status: "ok", mobileProtocol: MOBILE_PROTOCOL_MAX };
    },
  );

  // Returns every registered id-scheme view. Replaces the value a static
  // `PLACE_ID_SCHEMES` constant used to carry; reflects what integrations
  // actually registered at boot.
  fastify.get("/api/id-schemes", { config: { auth: "public" } }, async () =>
    listIdSchemeViews().map(({ buildUrl, ...view }) => ({
      ...view,
      linkable: typeof buildUrl === "function",
    })),
  );

  // Lists the loaded dynamic transit providers.
  fastify.get("/api/transit/registry", { config: { auth: "session" } }, async (req) => {
    await requireAuth(req);
    return { entries: registry.listEntries(), count: registry.entryCount };
  });
};
