import type { LoadedIntegration } from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  registerIntegrationRoute,
  registerIntegrationRouteDispatcher,
  resetIntegrationRoutes,
} from "../../integration-routes.js";
import { enterProviderRequest, installProviderAccess } from "../../services/provider-access.js";
import type { ProviderSnapshot } from "../../services/provider-operations.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
const NO_STORE = "private, no-store";
const MODEL = "/models/:provider/:sha256.glb" as const;

let app: FastifyInstance;
let revision: string;
let dispose: () => void;
const snapshot = (): ProviderSnapshot => ({
  revision,
  ready: true,
  localOnly: false,
  denied: new Set(),
  blocked: new Set(),
  approved: new Set(),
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
  it("keeps the header of a reviewed route that answers from local data", async () => {
    registerIntegrationRoute("landmark-models", "GET", MODEL, (_req, reply) => {
      reply.header("Cache-Control", IMMUTABLE);
      reply.send(Buffer.from("glb"));
    });
    await serve({ "landmark-models": { isBuiltIn: true } });
    expect(await cacheHeader("landmark-models/models/a/00.glb")).toBe(IMMUTABLE);
  });

  it("keeps every other answer out of browser caches", async () => {
    for (const [id, path] of [
      ["landmark-models", "/other"],
      ["weather", "/forecast"],
    ] as const)
      registerIntegrationRoute(id, "GET", path, (_req, reply) => {
        reply.header("Cache-Control", "public, max-age=600");
        reply.send({ ok: true });
      });
    await serve({ "landmark-models": { isBuiltIn: true }, weather: { isBuiltIn: true } });
    expect(await cacheHeader("landmark-models/other")).toBe(NO_STORE);
    expect(await cacheHeader("weather/forecast")).toBe(NO_STORE);
  });

  it("does not extend the exception to an installed integration or a missing header", async () => {
    registerIntegrationRoute("landmark-models", "GET", "/coverage", (_req, reply) => {
      reply.header("Cache-Control", "public, max-age=300");
      reply.send({ ok: true });
    });
    registerIntegrationRoute("overlay-sun-time", "GET", "/timezones", (_req, reply) => {
      reply.send({ ok: true });
    });
    await serve({
      "landmark-models": { isBuiltIn: false },
      "overlay-sun-time": { isBuiltIn: true },
    });
    expect(await cacheHeader("landmark-models/coverage")).toBe(NO_STORE);
    expect(await cacheHeader("overlay-sun-time/timezones")).toBe(NO_STORE);
  });

  it("never lets the answer to a request the policy overtook be stored", async () => {
    registerIntegrationRoute("landmark-models", "GET", "/coverage", (_req, reply) => {
      reply.header("Cache-Control", "public, max-age=300");
      revision = "second:";
      reply.send({ ok: true });
    });
    await serve({ "landmark-models": { isBuiltIn: true } });
    const response = await app.inject({ url: "/api/integrations/landmark-models/coverage" });
    expect(response.statusCode).toBe(503);
    expect(response.headers["cache-control"]).toBe(NO_STORE);
  });
});
