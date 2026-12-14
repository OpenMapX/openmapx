import { services } from "@openmapx/core/server";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockAdminSession } from "../../test/auth";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  preview: vi.fn(),
  platformPreview: vi.fn(),
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: async () => mocks.session } } }));
vi.mock("../../services/configuration-migration/inventory", () => ({
  configurationMigrationInventory: vi.fn(),
}));
vi.mock("../../services/platform-configuration-view", () => ({
  inspectPlatformConfiguration: vi.fn(),
  previewPlatformConfiguration: mocks.platformPreview,
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    runImmediateConfigurationMigrationPreview: mocks.preview,
    runImmediateConfigurationMigration: vi.fn(),
  },
}));

import { adminConfigurationMigrationRoute } from "../admin-configuration-migration";
import { adminPlatformRoute } from "../admin-platform";

let app: FastifyInstance;
const document = {
  format: "openmapx-configuration",
  version: 1,
  exportedAt: "2026-12-01T00:00:00.000Z",
  settings: {},
  platform: {
    version: 1,
    defaultRegion: { source: "database", value: "europe/austria" },
  } as const,
  integrations: [],
  serviceConfigs: [],
  bindings: [],
  installations: [],
  prerequisites: [],
};
const preview = (platform: Record<string, unknown> = document.platform) =>
  app.inject({
    method: "POST",
    url: "/api/admin/configuration-migration/preview",
    headers: { "idempotency-key": "migration-preview-key-01" },
    payload: { ...document, platform },
  });
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.session = mockAdminSession();
  app = Fastify();
  await app.register(adminConfigurationMigrationRoute, { prefix: "/api" });
  await app.register(adminPlatformRoute, { prefix: "/api" });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

it.each([
  { backupRecipients: { source: "host" } },
  { backupRecipients: { source: "database", value: [] } },
  {
    backupRecipients: {
      source: "database",
      value: ["age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz"],
    },
  },
  { backupRetentionDays: { source: "host" } },
  { backupRetentionDays: { source: "database", value: 14 } },
])("rejects backup policy before previewing an import or direct edit (%j)", async (policy) => {
  const platform = { ...document.platform, ...policy };
  const imported = await preview(platform);
  const direct = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/preview",
    headers: { "idempotency-key": "platform-preview-key-01" },
    payload: { expectedCurrentRevisionId: null, changes: platform },
  });
  for (const result of [imported, direct]) {
    expect(result.statusCode).toBe(400);
    expect(result.body).not.toContain("age15qy");
  }
  expect(mocks.preview).not.toHaveBeenCalled();
  expect(mocks.platformPreview).not.toHaveBeenCalled();
});

it("previews a region import without export keys", async () => {
  const result = {
    previewId: "11111111-1111-4111-8111-111111111111",
    fingerprint: "a".repeat(64),
    expectedCurrentRevisionId: null,
    changes: [{ scope: "platform", id: "platform", keys: [] }],
    platform: services.buildPlatformConfigurationPreview({
      actorId: "test-admin-id",
      previewId: "22222222-2222-4222-8222-222222222222",
      authPolicyRevision: "b".repeat(64),
      sourceRevision: "33333333-3333-4333-8333-333333333333",
      currentRevisionId: null,
      expectedCurrentRevisionId: null,
      changes: document.platform,
      env: { BACKUP_RECIPIENTS: "malformed" },
      services: [],
    }),
    prerequisites: [],
    denials: [],
    expiresAt: "2026-12-01T00:10:00.000Z",
  };
  mocks.preview.mockResolvedValue(result);
  const response = await preview();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual(result);
  expect(response.json().platform.values.defaultRegion).toBe("europe/austria");
  expect(response.body).not.toContain("backupRecipients");
  expect(response.body).not.toContain("backupRetentionDays");
  expect(mocks.preview).toHaveBeenCalledWith(expect.objectContaining({ document }));
});

it("keeps other validation failures generic", async () => {
  mocks.preview.mockRejectedValue(Error("/private/host/path secret-value"));
  const result = await preview();
  expect(result.statusCode).toBe(503);
  expect(result.body).not.toContain("secret-value");
});
