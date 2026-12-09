import { randomUUID } from "node:crypto";
import { createApiClient } from "@openmapx/core";
import {
  applyAdminPlatformConfiguration,
  getAdminPlatformConfiguration,
  previewAdminPlatformConfiguration,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import { services } from "@openmapx/core/server";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ADMIN_REAUTH_COOKIE_NAME } from "../../account/admin-reauthentication";
import { AdminJobFailure } from "../../services/admin-job-failure";
import { UpdateOpenConflict, UpdateOpenUnknown } from "../../services/open-update-guard";
import { mockAdminSession } from "../../test/auth";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  inspect: vi.fn(),
  preview: vi.fn(),
  apply: vi.fn(),
}));
vi.mock("../../auth", () => ({ auth: { api: { getSession: async () => mocks.session } } }));
vi.mock("../../services/platform-configuration-view", () => ({
  inspectPlatformConfiguration: mocks.inspect,
  previewPlatformConfiguration: mocks.preview,
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: { startPlatformConfiguration: mocks.apply },
}));

import { adminPlatformRoute } from "../admin-platform";

let app: FastifyInstance;
let client: ReturnType<typeof createApiClient>;
const request = { expectedCurrentRevisionId: null, changes: { version: 1 as const } };
let preview: ReturnType<typeof services.buildPlatformConfigurationPreview>;
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.session = mockAdminSession();
  preview = services.buildPlatformConfigurationPreview({
    actorId: "test-admin-id",
    previewId: randomUUID(),
    authPolicyRevision: "a".repeat(64),
    sourceRevision: randomUUID(),
    currentRevisionId: null,
    expectedCurrentRevisionId: null,
    changes: { version: 1 },
    env: {},
    services: [],
  });
  mocks.inspect.mockResolvedValue({
    expectedCurrentRevisionId: null,
    configuration: { version: 1 },
    values: preview.values,
    sources: preview.sources,
    pending: [],
  });
  mocks.preview.mockResolvedValue({
    preview,
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  });
  mocks.apply.mockResolvedValue({ ok: true, jobId: randomUUID() });
  app = Fastify();
  await app.register(adminPlatformRoute, { prefix: "/api" });
  client = createApiClient({ baseUrl: await app.listen({ host: "127.0.0.1", port: 0 }) });
});
afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
});
it("serves an administrator's effective configuration and retains a reviewed preview", async () => {
  expect(unwrapAdminResponse(await getAdminPlatformConfiguration({ client }))).toMatchObject({
    values: preview.values,
  });
  expect(
    unwrapAdminResponse(
      await previewAdminPlatformConfiguration(
        request,
        { "idempotency-key": "platform-preview-sdk-01" },
        { client },
      ),
    ),
  ).toMatchObject({ preview });
  const current = await app.inject({ url: "/api/admin/platform/configuration" });
  expect(current.statusCode).toBe(200);
  expect(current.json()).toMatchObject({ configuration: { version: 1 }, values: preview.values });
  expect(current.headers["cache-control"]).toBe("private, no-store");
  const result = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/preview",
    headers: { "idempotency-key": "platform-preview-key-01" },
    payload: request,
  });
  expect(result.statusCode).toBe(200);
  expect(result.json().preview.previewFingerprint).toBe(preview.previewFingerprint);
  expect(mocks.preview).toHaveBeenCalledWith(
    expect.objectContaining({ actorId: "test-admin-id", ...request }),
  );
});
it.each([
  null,
  { ...mockAdminSession(), user: { ...mockAdminSession().user, role: "support_admin" } },
])("requires the actual full-administrator guard", async (session) => {
  mocks.session = session;
  const result = await app.inject({ url: "/api/admin/platform/configuration" });
  expect(result.statusCode).toBe(session ? 403 : 401);
  expect(mocks.inspect).not.toHaveBeenCalled();
});
it("refuses impersonated preview authority", async () => {
  const actor = mockAdminSession();
  actor.session.impersonatedBy = "other";
  mocks.session = actor;
  const result = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/preview",
    headers: { "idempotency-key": "platform-preview-key-01" },
    payload: request,
  });
  expect(result.statusCode).toBe(403);
  expect(mocks.preview).not.toHaveBeenCalled();
});
it("rejects unknown input and missing mutation identity before invoking a producer", async () => {
  for (const payload of [request, { ...request, changes: { version: 1, arbitrary: true } }]) {
    const result = await app.inject({
      method: "POST",
      url: "/api/admin/platform/configuration/preview",
      ...(payload === request ? {} : { headers: { "idempotency-key": "platform-preview-key-01" } }),
      payload,
    });
    expect(result.statusCode).toBe(400);
  }
  expect(mocks.preview).not.toHaveBeenCalled();
});
it("refuses a recipient list this release cannot encrypt to as a bad request", async () => {
  const message = "Backup recipients entry 2 is not a recipient this release can encrypt to";
  mocks.preview.mockRejectedValue(new services.BackupRecipientsRefusal(message));
  const result = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/preview",
    headers: { "idempotency-key": "platform-preview-key-01" },
    payload: request,
  });
  expect(result.statusCode).toBe(400);
  expect(result.json()).toEqual({ error: message });
});
it("keeps host failure details out of public responses", async () => {
  mocks.inspect.mockRejectedValue(Error("/private/host/path secret-value"));
  const result = await app.inject({ url: "/api/admin/platform/configuration" });
  expect(result.statusCode).toBe(503);
  expect(result.body).not.toContain("secret-value");
  expect(result.body).not.toContain("/private");
});
it("returns the durable apply identity without putting session proof material into the public body", async () => {
  const body = {
    expectedCurrentRevisionId: null,
    previewFingerprint: preview.previewFingerprint,
    confirmations: preview.requiredConfirmation,
  };
  const result = await applyAdminPlatformConfiguration(
    body,
    { "idempotency-key": "platform-apply-key-001" },
    { client },
  );
  expect(result.status).toBe(202);
  expect(unwrapAdminResponse(result)).toEqual(await mocks.apply.mock.results[0]?.value);
  expect(mocks.apply).toHaveBeenCalledWith(
    expect.objectContaining({ ...body, actorId: "test-admin-id" }),
  );
  expect(JSON.stringify(result.data)).not.toContain("session");
});
it("requires the bound HttpOnly nonce for a domain proof and forwards it privately", async () => {
  const token = randomUUID(),
    nonce = Buffer.alloc(32, 7);
  const body = {
    expectedCurrentRevisionId: null,
    previewFingerprint: preview.previewFingerprint,
    confirmations: preview.requiredConfirmation,
    domainProofToken: token,
  };
  const headers = { "idempotency-key": "platform-proof-key-001" };
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/admin/platform/configuration/apply",
        headers,
        payload: body,
      })
    ).statusCode,
  ).toBe(409);
  expect(mocks.apply).not.toHaveBeenCalled();
  const response = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/apply",
    headers: { ...headers, cookie: `${ADMIN_REAUTH_COOKIE_NAME}=${nonce.toString("base64url")}` },
    payload: body,
  });
  expect(response.statusCode).toBe(202);
  expect(mocks.apply).toHaveBeenCalledWith(
    expect.objectContaining({
      proof: {
        challengeId: token,
        sessionId: "test-session-id",
        nonce,
      },
    }),
  );
  expect(response.body).not.toContain(token);
  expect(response.body).not.toContain(nonce.toString("base64url"));
});
it("reports a changed retained mutation as a conflict without exposing internal failure details", async () => {
  mocks.apply.mockRejectedValue(
    new AdminJobFailure("private internal context", { errorCode: "CONFLICT" }),
  );
  const result = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/apply",
    headers: { "idempotency-key": "platform-conflict-001" },
    payload: {
      expectedCurrentRevisionId: null,
      previewFingerprint: preview.previewFingerprint,
      confirmations: preview.requiredConfirmation,
    },
  });
  expect(result.statusCode).toBe(409);
  expect(result.body).not.toContain("private internal");
});

it.each([
  [
    new UpdateOpenConflict("0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f", "1.0.0", "1.1.0"),
    "An update to 1.1.0 is open. Finish it or return to 1.0.0 first.",
  ],
  [
    new UpdateOpenUnknown(),
    "The operations agent did not report whether an update is open; try again.",
  ],
])(
  "answers an apply refused while an update is open with 409 and its sentence (%s)",
  async (refusal, sentence) => {
    mocks.apply.mockRejectedValue(refusal);
    const result = await app.inject({
      method: "POST",
      url: "/api/admin/platform/configuration/apply",
      headers: { "idempotency-key": "platform-update-open-001" },
      payload: {
        expectedCurrentRevisionId: null,
        previewFingerprint: preview.previewFingerprint,
        confirmations: preview.requiredConfirmation,
      },
    });
    expect(result.statusCode).toBe(409);
    expect(result.json()).toEqual({ error: sentence });
  },
);
it("transports a checked-release preview identity without accepting caller image or path authority", async () => {
  const release = { releaseId: "checked-release-01", manifestDigest: "b".repeat(64) };
  mocks.preview.mockResolvedValueOnce({
    preview: { ...preview, release },
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  });
  const result = unwrapAdminResponse(
    await previewAdminPlatformConfiguration(
      { ...request, release },
      { "idempotency-key": "platform-release-preview-01" },
      { client },
    ),
  );
  expect(result.preview).toHaveProperty("release", release);
  expect(mocks.preview).toHaveBeenCalledWith(
    expect.objectContaining({ actorId: "test-admin-id", release }),
  );
  mocks.preview.mockClear();
  const invalid = await app.inject({
    method: "POST",
    url: "/api/admin/platform/configuration/preview",
    headers: { "idempotency-key": "platform-release-preview-02" },
    payload: {
      ...request,
      release: { ...release, images: { "ops-agent": "foreign:latest" }, path: "/host/file" },
    },
  });
  expect(invalid.statusCode).toBe(400);
  expect(mocks.preview).not.toHaveBeenCalled();
});

it("accepts the CLI's real-session release-only headers and bodies on the public routes", async () => {
  const address = app.server.address();
  if (!address || typeof address === "string") throw Error("Fixture address unavailable");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = {
    cookie: "__Secure-better-auth.session_token=synthetic.signed",
    origin: "https://maps.example.test",
    "content-type": "application/json",
    "idempotency-key": "update:synthetic-cli-preview-01",
  };
  const body = {
    ...request,
    release: { releaseId: "checked-release", manifestDigest: "a".repeat(64) },
  };
  const reviewed = await fetch(`${base}/api/admin/platform/configuration/preview`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  expect(reviewed.status).toBe(200);
  expect(mocks.preview).toHaveBeenLastCalledWith({
    ...body,
    actorId: "test-admin-id",
    operationKey: expect.stringMatching(/^opk1_/),
  });
  const applied = await fetch(`${base}/api/admin/platform/configuration/apply`, {
    method: "POST",
    headers: { ...headers, "idempotency-key": "update:synthetic-cli-apply-0001" },
    body: JSON.stringify({
      expectedCurrentRevisionId: null,
      previewFingerprint: preview.previewFingerprint,
      confirmations: preview.requiredConfirmation,
    }),
  });
  expect(applied.status).toBe(202);
  expect(mocks.apply).toHaveBeenLastCalledWith({
    actorId: "test-admin-id",
    operationKey: expect.stringMatching(/^opk1_/),
    expectedCurrentRevisionId: null,
    previewFingerprint: preview.previewFingerprint,
    confirmations: preview.requiredConfirmation,
  });
});
