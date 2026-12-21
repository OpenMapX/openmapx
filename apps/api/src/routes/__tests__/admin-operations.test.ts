import { createApiClient } from "@openmapx/core";
import {
  previewAdminOperation,
  runAdminOperation,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers.js";
import { administrationSdkFetch } from "./helpers/administration-sdk-fetch";

const {
  session: fakeSession,
  getAdminSession: mockGetAdminSession,
  requireAdmin: mockRequireAdmin,
  writeAuditLog: mockWriteAuditLog,
} = installAdminRouteMocks();

const dataFacts = {
  applied: {
    revisionId: `cfg1_${"a".repeat(43)}`,
    facts: {
      version: 1,
      enabled: ["osrm"],
      region: "europe/germany",
      countries: [],
      basemap: "hosted",
    },
  },
  allowedRegions: ["europe/germany"],
  allowedCountries: ["DE", "AT"],
  existingExtracts: [],
};
const getFacts = vi.fn(async () => ({ status: 200, data: dataFacts }));
vi.mock("@openmapx/core/data-manager-sdk", async (original) => ({
  ...(await original<typeof import("@openmapx/core/data-manager-sdk")>()),
  getDataUpdateFacts: () => getFacts(),
}));

const lookup = vi.fn().mockResolvedValue(null);
vi.mock("../../services/retained-maintenance-job", () => ({
  lookupMaintenanceJob: (...args: unknown[]) => lookup(...args),
  MaintenanceRequestConflict: class extends Error {},
}));
const mockJobRunnerEnqueue = vi.fn().mockResolvedValue("job-123");
vi.mock("../../services/job-runner.js", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => mockJobRunnerEnqueue(...args),
    enqueueMaintenance: (...args: unknown[]) => mockJobRunnerEnqueue(...args),
  },
}));
vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  findRepoRoot: () => "/repo",
}));
vi.mock("../../services/service-registry.js", () => ({
  getServiceRegistry: () => ({ list: () => [] }),
}));

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-secret-for-refresh-confirmation-tests");
  const { adminOperationsRoute } = await import("../admin-operations.js");
  app = await createAdminTestApp(adminOperationsRoute);
});

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  mockJobRunnerEnqueue.mockClear();
  mockWriteAuditLog.mockClear();
});

describe("GET /admin/operations", () => {
  it("serves the browser contract without server-only members", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/operations" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { operations: Array<Record<string, unknown>> };
    expect(body.operations.map((operation) => operation.id)).toContain("search-index-build");
    for (const operation of body.operations) {
      expect(operation).not.toHaveProperty("effect");
      expect(operation).not.toHaveProperty("input");
      expect(Array.isArray(operation.fields)).toBe(true);
    }
  });

  it("rejects unauthenticated requests", async () => {
    mockRequireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );
    const res = await app.inject({ method: "GET", url: "/admin/operations" });
    expect(res.statusCode).toBe(401);
  });
});

describe("POST /admin/operations/:id/preview", () => {
  it("returns normalized input and preview lines without side effects", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/operations/update/preview",
      payload: { region: " europe/germany ", countries: "de, at", failFast: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      input: { region: "europe/germany", countries: ["DE", "AT"], failFast: true },
      preview: [
        "Download OSM for europe/germany",
        "Refresh transit for AT, DE. Confirming permits a MOTIS restart and interruption during promotion.",
        "Stop at the first failing step",
      ],
      risk: "normal",
      update: {
        version: 1,
        confirmationToken: expect.any(String),
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        revisionId: dataFacts.applied.revisionId,
        steps: ["osm", "transit"],
        builds: ["osrm"],
        region: "europe/germany",
        countries: ["AT", "DE"],
        followUp: [],
        links: [],
        enabled: ["osrm"],
      },
    });
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("includes confirmation copy for destructive operations", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/operations/clean/preview",
      payload: { target: "osm" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { risk: string; confirmation?: { title: string } };
    expect(body.risk).toBe("destructive");
    expect(body.confirmation?.title).toBe("Confirm data cleanup");
  });

  it("reports validation issues with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/operations/search-index-build/preview",
      payload: { region: "../etc" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: string; issues: unknown[] };
    expect(Object.keys(body).sort()).toEqual(["error", "issues"]);
    expect(body.error).toMatch(/region/);
    expect(body.issues.length).toBeGreaterThan(0);
  });

  it("returns 404 for unknown operations", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/operations/rm-rf/preview",
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Unknown operation" });
  });
});

describe("POST /admin/operations/:id/run", () => {
  it("enqueues and audits a search-index build", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/operations/search-index-build/run",
      payload: { region: "europe/germany" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, jobId: "job-123" });
    expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
      "data.operation.run",
      { operation: "search-index-build", version: 1, input: { region: "europe/germany" } },
      fakeSession.user.id,
    );
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: "search-index-build",
        action: "data.operation.run",
        details: { region: "europe/germany" },
      }),
    );
  });

  it("rejects caller URL/output/argv/environment for the retired remote API-key generator", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/operations/generate-api-keys/run",
      payload: {
        repoUrl: "https://attacker.example/catalog.git",
        output: "/etc/passwd",
        argv: ["--output", "/etc/passwd"],
        environment: { NODE_OPTIONS: "--require=/tmp/payload" },
      },
    });
    expect(response.statusCode).toBe(404);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("rejects operation-inapplicable fields before enqueue", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/operations/download-fonts/run",
      payload: { region: "europe/germany" },
    });
    expect(response.statusCode).toBe(400);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });

  it("accepts an empty body for parameterless operations", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/operations/link/run",
    });
    expect(response.statusCode).toBe(200);
    expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
      "data.operation.run",
      { operation: "link", version: 1, input: {} },
      fakeSession.user.id,
    );
  });

  it("returns 404 for unknown operations", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/operations/rm-rf/run",
      payload: {},
    });
    expect(response.statusCode).toBe(404);
    expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  });
});

it("checks submitted inputs, policy, projection and revision before queueing", async () => {
  const request = (action: string, payload: Record<string, string>) =>
    app.inject({ method: "POST", url: `/admin/operations/update/${action}`, payload });
  const preview = (await request("preview", {})).json();
  const confirm = {
    previewDigest: preview.update.digest,
    confirmationToken: preview.update.confirmationToken,
  };
  expect((await request("run", { previewDigest: preview.update.digest })).statusCode).toBe(409);
  mockGetAdminSession.mockReturnValueOnce({ user: { id: "other" } });
  expect((await request("run", confirm)).statusCode).toBe(409);
  expect((await request("run", { ...confirm, previewDigest: "b".repeat(64) })).statusCode).toBe(
    409,
  );
  expect((await request("run", {})).statusCode).toBe(409);
  expect((await request("run", { ...confirm, countries: "de" })).statusCode).toBe(409);
  for (const data of [
    { ...dataFacts, allowedCountries: ["DE"] },
    { ...dataFacts, allowedRegions: [] },
    { ...dataFacts, applied: { ...dataFacts.applied, revisionId: `cfg1_${"b".repeat(43)}` } },
    {
      ...dataFacts,
      applied: { ...dataFacts.applied, facts: { ...dataFacts.applied.facts, version: 2 } },
    },
  ]) {
    getFacts.mockResolvedValueOnce({ status: 200, data });
    expect((await request("run", confirm)).statusCode).toBe(409);
  }
  expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
  expect(mockWriteAuditLog).not.toHaveBeenCalled();
  expect((await request("run", confirm)).statusCode).toBe(200);
  expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
    "data.operation.run",
    { operation: "update", version: 2, input: {}, previewDigest: confirm.previewDigest },
    fakeSession.user.id,
    expect.objectContaining({ key: expect.stringMatching(/^refresh:/) }),
  );
});
it("previews empty work but never creates an empty job", async () => {
  const data = {
    ...dataFacts,
    applied: { ...dataFacts.applied, facts: { ...dataFacts.applied.facts, enabled: [] } },
  };
  getFacts
    .mockResolvedValueOnce({ status: 200, data })
    .mockResolvedValueOnce({ status: 200, data });
  const response = await app.inject({
    method: "POST",
    url: "/admin/operations/update/preview",
    payload: {},
  });
  expect(response.json().update).toMatchObject({ steps: [], countries: [], region: null });
  const result = await app.inject({
    method: "POST",
    url: "/admin/operations/update/run",
    payload: {
      previewDigest: response.json().update.digest,
      confirmationToken: response.json().update.confirmationToken,
    },
  });
  expect(result.statusCode).toBe(409);
  expect(mockJobRunnerEnqueue).not.toHaveBeenCalled();
});

it("passes preview identity and raw fields through Fastify and the generated client", async () => {
  const { adminOperationsRoute } = await import("../admin-operations.js");
  const server = await createAdminTestApp(adminOperationsRoute, { prefix: "/api" });
  vi.stubGlobal("fetch", administrationSdkFetch(server));
  try {
    const options = {
      client: createApiClient({ baseUrl: "https://app.test", credentials: "include" }),
    };
    const raw = { countries: "de, at", failFast: true };
    const preview = unwrapAdminResponse(await previewAdminOperation("update", raw, options));
    expect(preview.update?.countries).toEqual(["AT", "DE"]);
    expect(preview.update?.digest).toMatch(/^[a-f0-9]{64}$/);
    const previewDigest = preview.update?.digest;
    const confirmationToken = preview.update?.confirmationToken;
    const job = unwrapAdminResponse(
      await runAdminOperation("update", { ...raw, previewDigest, confirmationToken }, options),
    );
    expect(job.jobId).toBe("job-123");
    expect(mockJobRunnerEnqueue).toHaveBeenCalledWith(
      "data.operation.run",
      { operation: "update", version: 2, input: raw, previewDigest },
      fakeSession.user.id,
      expect.objectContaining({ key: expect.stringMatching(/^refresh:/) }),
    );
  } finally {
    await server.close();
    vi.unstubAllGlobals();
  }
});

it("returns the retained job before live checks and issues distinct identities for later previews", async () => {
  const request = (action: string, payload: Record<string, string>) =>
    app.inject({ method: "POST", url: `/admin/operations/update/${action}`, payload });
  const first = (await request("preview", {})).json().update;
  const second = (await request("preview", {})).json().update;
  expect(first.digest).toBe(second.digest);
  expect(first.confirmationToken).not.toBe(second.confirmationToken);
  const confirm = { previewDigest: first.digest, confirmationToken: first.confirmationToken };
  expect((await request("run", confirm)).json()).toEqual({ ok: true, jobId: "job-123" });
  const identity = mockJobRunnerEnqueue.mock.calls[0]?.[3];
  getFacts.mockClear();
  lookup.mockResolvedValueOnce("job-123");
  const now = vi.spyOn(Date, "now").mockReturnValue(identity.expiresAt + 1);
  try {
    expect((await request("run", confirm)).json()).toEqual({ ok: true, jobId: "job-123" });
    expect(lookup).toHaveBeenLastCalledWith(
      "data.operation.run",
      { operation: "update", version: 2, input: {}, previewDigest: first.digest },
      fakeSession.user.id,
      identity.key,
    );
    expect((await request("run", confirm)).statusCode).toBe(409);
    expect(getFacts).not.toHaveBeenCalled();
    expect(mockJobRunnerEnqueue).toHaveBeenCalledOnce();
    expect(mockWriteAuditLog).toHaveBeenCalledOnce();
  } finally {
    now.mockRestore();
  }
});
