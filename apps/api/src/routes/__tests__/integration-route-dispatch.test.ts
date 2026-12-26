import type { LoadedIntegration } from "@openmapx/integration-framework";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  beginIntegrationRouteStaging,
  commitIntegrationRouteStaging,
  findIntegrationRoute,
  registerIntegrationRoute,
  registerIntegrationRouteDispatcher,
  resetIntegrationRoutes,
  rollbackIntegrationRouteStaging,
} from "../../integration-routes.js";

describe("pre-indexed integration route dispatch", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    resetIntegrationRoutes();
    app = Fastify({ logger: false });
    registerIntegrationRouteDispatcher(
      app,
      new Map<string, LoadedIntegration>([
        ["demo", { id: "demo", enabled: true } as unknown as LoadedIntegration],
        ["disabled", { id: "disabled", enabled: false } as unknown as LoadedIntegration],
      ]),
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    resetIntegrationRoutes();
  });

  it("prefers static routes over parameterized routes of lower score and preserves exact score precedence", async () => {
    registerIntegrationRoute("demo", "GET", "/items/:id", (req, reply) =>
      reply.send({ kind: "param", params: req.params }),
    );
    registerIntegrationRoute("demo", "GET", "/items/featured", (_req, reply) =>
      reply.send({ kind: "static" }),
    );
    registerIntegrationRoute("demo", "GET", "/files/*", (req, reply) =>
      reply.send({ kind: "wildcard", params: req.params }),
    );
    registerIntegrationRoute("demo", "GET", "/files/latest", (_req, reply) =>
      reply.send({ kind: "files-static" }),
    );

    const staticRes = await app.inject({
      method: "GET",
      url: "/api/integrations/demo/items/featured",
    });
    expect(staticRes.statusCode).toBe(200);
    expect(staticRes.json()).toEqual({ kind: "static" });

    const paramRes = await app.inject({
      method: "GET",
      url: "/api/integrations/demo/items/item-42",
    });
    expect(paramRes.statusCode).toBe(200);
    expect(paramRes.json()).toEqual({ kind: "param", params: { id: "item-42" } });

    const filesStatic = await app.inject({
      method: "GET",
      url: "/api/integrations/demo/files/latest",
    });
    expect(filesStatic.statusCode).toBe(200);
    expect(filesStatic.json()).toEqual({ kind: "files-static" });

    const filesWild = await app.inject({
      method: "GET",
      url: "/api/integrations/demo/files/a/b/c.txt",
    });
    expect(filesWild.statusCode).toBe(200);
    expect(filesWild.json()).toEqual({ kind: "wildcard", params: { "*": "a/b/c.txt" } });
  });

  it("preserves exact score and registration-order precedence even when a dynamic route outscores a short static route", () => {
    // routeScore("/x/:veryLongParameterName") = 25 + 10 + 4 = 39
    // routeScore("/x/a") = 4 + 10 + 10 = 24
    registerIntegrationRoute("demo", "GET", "/x/:veryLongParameterName", (_req, reply) =>
      reply.send({ which: "dynamic" }),
    );
    registerIntegrationRoute("demo", "GET", "/x/a", (_req, reply) =>
      reply.send({ which: "static" }),
    );

    const hit = findIntegrationRoute("demo", "GET", "/x/a");
    expect(hit?.route.path).toBe("/x/:veryLongParameterName");
    expect(hit?.params).toEqual({ veryLongParameterName: "a" });
  });

  it("matches mixed regex segments, rejects empty param segments, and decodes encoded slashes once", async () => {
    registerIntegrationRoute("demo", "GET", "/models/:provider/:sha256.glb", (req, reply) =>
      reply.send({ params: req.params }),
    );
    registerIntegrationRoute("demo", "GET", "/items/:id/status", (req, reply) =>
      reply.send({ params: req.params }),
    );

    const glb = await app.inject({
      method: "GET",
      url: "/api/integrations/demo/models/open%2F3d/abc123.glb",
    });
    expect(glb.statusCode).toBe(200);
    expect(glb.json()).toEqual({ params: { provider: "open/3d", sha256: "abc123" } });

    const wrongExt = await app.inject({
      method: "GET",
      url: "/api/integrations/demo/models/open/abc123.png",
    });
    expect(wrongExt.statusCode).toBe(404);

    // An empty segment does not satisfy `:id` ([^/]+)
    expect(findIntegrationRoute("demo", "GET", "/items//status")).toBeNull();
  });

  it("maps HEAD to GET and returns 404 for wrong method, unknown integration, or disabled integration", async () => {
    registerIntegrationRoute("demo", "GET", "/ping", (_req, reply) => reply.send({ ok: true }));
    registerIntegrationRoute("disabled", "GET", "/ping", (_req, reply) => reply.send({ ok: true }));

    const headRes = await app.inject({ method: "HEAD", url: "/api/integrations/demo/ping" });
    expect(headRes.statusCode).toBe(200);

    const wrongMethod = await app.inject({ method: "POST", url: "/api/integrations/demo/ping" });
    expect(wrongMethod.statusCode).toBe(404);

    const unknownInt = await app.inject({ method: "GET", url: "/api/integrations/unknown/ping" });
    expect(unknownInt.statusCode).toBe(404);

    const disabledInt = await app.inject({ method: "GET", url: "/api/integrations/disabled/ping" });
    expect(disabledInt.statusCode).toBe(404);
  });

  it("replaces the route table atomically on staged commit and preserves live routes on rollback", async () => {
    registerIntegrationRoute("demo", "GET", "/v1", (_req, reply) => reply.send({ gen: "v1" }));

    beginIntegrationRouteStaging();
    registerIntegrationRoute("demo", "GET", "/v2", (_req, reply) => reply.send({ gen: "v2" }));

    // Before commit, live table still serves /v1 and not /v2.
    expect((await app.inject({ method: "GET", url: "/api/integrations/demo/v1" })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: "GET", url: "/api/integrations/demo/v2" })).statusCode).toBe(
      404,
    );

    rollbackIntegrationRouteStaging();
    expect((await app.inject({ method: "GET", url: "/api/integrations/demo/v1" })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: "GET", url: "/api/integrations/demo/v2" })).statusCode).toBe(
      404,
    );

    beginIntegrationRouteStaging();
    registerIntegrationRoute("demo", "GET", "/v2", (_req, reply) => reply.send({ gen: "v2" }));
    commitIntegrationRouteStaging();

    expect((await app.inject({ method: "GET", url: "/api/integrations/demo/v1" })).statusCode).toBe(
      404,
    );
    const v2 = await app.inject({ method: "GET", url: "/api/integrations/demo/v2" });
    expect(v2.statusCode).toBe(200);
    expect(v2.json()).toEqual({ gen: "v2" });
  });
});
