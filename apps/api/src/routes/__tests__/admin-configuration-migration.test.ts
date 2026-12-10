import { services } from "@openmapx/core/server";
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
  platform: {
    version: 1,
    backupRecipients: {
      source: "database",
      value: ["age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj"],
    },
  },
  integrations: [],
  serviceConfigs: [],
  bindings: [],
  installations: [],
  prerequisites: [],
};
const preview = () =>
  app.inject({
    method: "POST",
    url: "/api/admin/configuration-migration/preview",
    headers: { "idempotency-key": "migration-preview-key-01" },
    payload: document,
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

it("refuses a recipient list this release cannot encrypt to as a bad request, like the platform preview", async () => {
  const message = "Backup recipients entry 1 is not a recipient this release can encrypt to";
  mocks.preview.mockRejectedValue(new services.BackupRecipientsRefusal(message));
  const result = await preview();
  expect(result.statusCode).toBe(400);
  expect(result.json()).toEqual({ error: message });
  expect(mocks.preview).toHaveBeenCalledWith(expect.objectContaining({ document }));
});

it("keeps other validation failures generic", async () => {
  mocks.preview.mockRejectedValue(Error("/private/host/path secret-value"));
  const result = await preview();
  expect(result.statusCode).toBe(503);
  expect(result.body).not.toContain("secret-value");
});
