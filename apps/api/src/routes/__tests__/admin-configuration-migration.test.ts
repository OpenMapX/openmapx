import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockAdminSession } from "../../test/auth";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  preview: vi.fn(),
  apply: vi.fn(),
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: async () => mocks.session } } }));
vi.mock("../../services/configuration-migration/inventory", () => ({
  configurationMigrationInventory: vi.fn(),
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    runImmediateConfigurationMigrationPreview: mocks.preview,
    runImmediateConfigurationMigration: mocks.apply,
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
])("refuses deployment values in preview and apply requests", async (extra) => {
  expect((await preview(extra)).statusCode).toBe(400);
  expect(mocks.preview).not.toHaveBeenCalled();
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/configuration-migration/apply",
    headers: { "idempotency-key": "migration-apply-key-01" },
    payload: {
      previewId: "0199f402-a901-7000-8000-000000000001",
      fingerprint: "a".repeat(64),
      ...extra,
    },
  });
  expect(response.statusCode).toBe(400);
  expect(mocks.apply).not.toHaveBeenCalled();
});
