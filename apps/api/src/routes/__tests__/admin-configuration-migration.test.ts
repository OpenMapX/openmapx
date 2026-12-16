import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockAdminSession } from "../../test/auth";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  preview: vi.fn(),
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: async () => mocks.session } } }));
vi.mock("../../services/configuration-migration/inventory", () => ({
  configurationMigrationInventory: vi.fn(),
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    runImmediateConfigurationMigrationPreview: mocks.preview,
    runImmediateConfigurationMigration: vi.fn(),
  },
}));

import { adminConfigurationMigrationRoute } from "../admin-configuration-migration";

let app: FastifyInstance;
const document = {
  format: "openmapx-configuration",
  version: 1,
  exportedAt: "2026-12-01T00:00:00.000Z",
  settings: {},
  integrations: [],
  bindings: [],
  installations: [],
  prerequisites: [],
};
const preview = (extra: Record<string, unknown>) =>
  app.inject({
    method: "POST",
    url: "/api/admin/configuration-migration/preview",
    headers: { "idempotency-key": "migration-preview-key-01" },
    payload: { ...document, ...extra },
  });
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.session = mockAdminSession();
  app = Fastify();
  await app.register(adminConfigurationMigrationRoute, { prefix: "/api" });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});
it.each([
  { platform: { version: 1, domain: { source: "database", value: "other.example" } } },
  { serviceConfigs: [{ serviceId: "dawarich-app", config: { TIME_ZONE: "Europe/Berlin" } }] },
])("refuses deployment values before staging a preview", async (extra) => {
  expect((await preview(extra)).statusCode).toBe(400);
  expect(mocks.preview).not.toHaveBeenCalled();
});
