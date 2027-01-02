import type { LoadedIntegration } from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  registerIntegrationRoute,
  registerIntegrationRouteDispatcher,
  resetIntegrationRoutes,
} from "../../integration-routes.js";
import {
  enterProviderRequest,
  installProviderAccess,
  type ProviderSnapshot,
} from "../../services/provider-access.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
const NO_STORE = "private, no-store";
const CACHEABLE = { browserCache: true };

let app: FastifyInstance;
let revision: string;
let dispose: () => void;
const snapshot = (): ProviderSnapshot => ({
  revision,
  ready: true,
  localOnly: false,
  denied: new Set(),
  blocked: new Set(),
  enabled: new Set(),
});

/** A server whose integrations answer with their own cache header. */
async function serve(integrations: Record<string, Partial<LoadedIntegration>>) {
  app = Fastify({ logger: false });
  app.addHook("onRequest", (_request, _reply, done) => enterProviderRequest(done));
  registerIntegrationRouteDispatcher(
    app,
    new Map(
      Object.entries(integrations).map(([id, integration]) => [
        id,
        { id, enabled: true, ...integration } as unknown as LoadedIntegration,
      ]),
    ),
  );
  await app.ready();
}

const cacheHeader = async (url: string) =>
  (await app.inject({ url: `/api/integrations/${url}` })).headers["cache-control"];

beforeEach(() => {
  resetIntegrationRoutes();
  revision = "first:";
  dispose = installProviderAccess(snapshot);
});

afterEach(async () => {
  await app.close();
  resetIntegrationRoutes();
  dispose();
});

describe("integration route browser caching", () => {
  it.each([true, false])(
    "keeps the header of a route that says its answer may stay (built-in %s)",
    async (isBuiltIn) => {
      registerIntegrationRoute(
        "models",
        "GET",
        "/models/:sha256",
        (_req, reply) => {
          reply.header("Cache-Control", IMMUTABLE);
          reply.send(Buffer.from("glb"));
        },
        CACHEABLE,
      );
      await serve({ models: { isBuiltIn } });
      expect(await cacheHeader("models/models/00")).toBe(IMMUTABLE);
    },
  );

  it("keeps every other answer out of browser caches", async () => {
    registerIntegrationRoute("weather", "GET", "/forecast", (_req, reply) => {
      reply.header("Cache-Control", "public, max-age=600");
      reply.send({ ok: true });
    });
    registerIntegrationRoute(
      "weather",
      "GET",
      "/without-header",
      (_req, reply) => {
        reply.send({ ok: true });
      },
      CACHEABLE,
    );
    await serve({ weather: { isBuiltIn: true } });
    expect(await cacheHeader("weather/forecast")).toBe(NO_STORE);
    expect(await cacheHeader("weather/without-header")).toBe(NO_STORE);
  });

  it("never lets the answer to a request the policy overtook be stored", async () => {
    registerIntegrationRoute(
      "landmark-models",
      "GET",
      "/coverage",
      (_req, reply) => {
        reply.header("Cache-Control", "public, max-age=300");
        revision = "second:";
        reply.send({ ok: true });
      },
      CACHEABLE,
    );
    await serve({ "landmark-models": { isBuiltIn: true } });
    const response = await app.inject({ url: "/api/integrations/landmark-models/coverage" });
    expect(response.statusCode).toBe(503);
    expect(response.headers["cache-control"]).toBe(NO_STORE);
  });
});
