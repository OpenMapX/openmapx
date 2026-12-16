import { createApiClient } from "@openmapx/core";
import { getAdminPlatformConfiguration, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockAdminSession } from "../../test/auth";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: async () => mocks.session } } }));

import { adminPlatformRoute } from "../admin-platform";

let app: FastifyInstance;
let client: ReturnType<typeof createApiClient>;
beforeEach(async () => {
  mocks.session = mockAdminSession();
  vi.stubEnv("DOMAIN", "maps.example.org");
  vi.stubEnv("ACME_EMAIL", "owner@example.org");
  vi.stubEnv("OPENMAPX_REGION", "example");
  app = Fastify();
  await app.register(adminPlatformRoute, { prefix: "/api" });
  client = createApiClient({ baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }) });
});
afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
});
it("serves the running API's host settings to administrators only", async () => {
  expect(unwrapAdminResponse(await getAdminPlatformConfiguration({ client }))).toEqual({
    values: {
      domain: "maps.example.org",
      acmeEmail: "owner@example.org",
      defaultRegion: "example",
    },
  });
  mocks.session = null;
  expect((await getAdminPlatformConfiguration({ client })).status).toBe(401);
});
it.each(["preview", "apply"])("has no %s route", async (action) => {
  expect(
    (await app.inject({ method: "POST", url: "/api/admin/platform/configuration/" + action }))
      .statusCode,
  ).toBe(404);
});
