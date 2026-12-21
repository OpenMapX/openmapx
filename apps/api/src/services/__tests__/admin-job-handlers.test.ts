import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

vi.mock("@openmapx/core/data-manager-sdk", async (original) => ({
  ...(await original<typeof import("@openmapx/core/data-manager-sdk")>()),
  getDataUpdateFacts: async () => ({
    status: 200,
    data: {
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
    },
  }),
}));
const runCliMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const runAdminOperationMock = vi.hoisted(() => vi.fn());
// Stub the heavy import chain so the argv-guard tests don't bring in the real
// service registry, postgres client, or CLI runner. We only exercise pure
// validation helpers.
vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  findRepoRoot: () => "/repo",
}));
vi.mock("@openmapx/core", () => ({
  validatePublicUrl: (url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error("not a public url");
  },
}));
vi.mock("../admin-cli", () => ({
  assertValidBackupName: vi.fn(),
  runOpenmapxCliJobCommand: runCliMock,
}));
vi.mock("../admin-data-children", () => ({
  runAdminDataOperation: runAdminOperationMock,
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => [
      { manifest: { id: "valhalla" } },
      { manifest: { id: "osrm" } },
      { manifest: { id: "motis" } },
      { manifest: { id: "api" } },
    ],
  }),
}));

vi.mock("../retained-maintenance-job", () => ({
  lookupMaintenanceJob: async () => null,
  MaintenanceRequestConflict: class extends Error {},
}));
const enqueue = vi.fn().mockResolvedValue("queued-job");
const audit = vi.fn();
vi.mock("../job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => enqueue(...args),
    enqueueMaintenance: (...args: unknown[]) => enqueue(...args),
  },
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: (...args: unknown[]) => audit(...args) }));
vi.mock("../../utils/require-admin", () => ({
  requireAdmin: async () => ({ user: { id: "admin" } }),
  getAdminSession: () => ({ user: { id: "admin" } }),
}));
const { adminOperationsRoute } = await import("../../routes/admin-operations");

const { handleDataOperationJob } = await import("../admin-job-handlers");

describe("admin job handlers", () => {
  describe("data operations", () => {
    function dataCtx(payload: Record<string, unknown>) {
      return {
        jobId: "job",
        payload,
        signal: new AbortController().signal,
        log: vi.fn(),
        setProgress: vi.fn(),
        checkpoint: vi.fn(),
      };
    }

    // Queuing normalized countries makes the actual execution parser reject a valid request.
    it.each([
      [
        { region: "europe/germany", countries: "de, at", failFast: true },
        {
          kind: "update",
          region: "europe/germany",
          countries: ["DE", "AT"],
          failFast: true,
        },
      ],
      [{ countries: "  , " }, { kind: "update" }],
      [{}, { kind: "update" }],
    ])("executes actual update route payload %j exactly once", async (raw, effect) => {
      vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-secret-for-refresh-confirmation-tests");
      enqueue.mockClear();
      audit.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        const preview = await app.inject({
          method: "POST",
          url: "/admin/operations/update/preview",
          payload: raw,
        });
        expect(preview.statusCode).toBe(200);
        expect(preview.json().preview.length).toBeGreaterThan(0);
        const response = await app.inject({
          method: "POST",
          url: "/admin/operations/update/run",
          payload: {
            ...raw,
            previewDigest: preview.json().update.digest,
            confirmationToken: preview.json().update.confirmationToken,
          },
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        const ctx = dataCtx(payload);
        await handleDataOperationJob(ctx);
        expect(runAdminOperationMock.mock.calls).toEqual([[ctx, effect]]);
        expect(payload).toEqual({
          operation: "update",
          version: 2,
          input: raw,
          previewDigest: preview.json().update.digest,
        });
        expect(audit.mock.calls[0]?.[0].details).toEqual(preview.json().input);
      } finally {
        vi.unstubAllEnvs();
        await app.close();
      }
    });

    it.each([
      ["download-osm", { region: "  " }, { kind: "download-osm" }],
      [
        "convert-overpass",
        { region: " europe/germany " },
        { kind: "convert-overpass", region: "europe/germany" },
      ],
      ["clean", { target: " osm " }, { kind: "clean", target: "osm" }],
      [
        "overture-sync",
        { region: " europe/germany " },
        { kind: "overture-sync", region: "europe/germany" },
      ],
      [
        "overture-conflate",
        { region: " europe/germany " },
        { kind: "overture-conflate", region: "europe/germany" },
      ],
      [
        "search-index-build",
        { region: " europe/germany " },
        { kind: "search-index-build", region: "europe/germany" },
      ],
    ])("round trips other transforming catalogue input %s", async (id, raw, effect) => {
      enqueue.mockClear();
      audit.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        const response = await app.inject({
          method: "POST",
          url: `/admin/operations/${id}/run`,
          payload: raw,
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        expect(payload).toEqual({
          operation: id,
          version: 1,
          input: raw,
        });
        const ctx = dataCtx(payload);
        const result = await handleDataOperationJob(ctx);
        if (id === "overture-sync")
          expect(result).toEqual({ operation: "overture-sync", resourceId: "europe/germany" });
        expect(runCliMock).not.toHaveBeenCalled();
        expect(runAdminOperationMock.mock.calls).toEqual([[ctx, effect]]);
        if (id === "overture-conflate")
          expect(audit.mock.calls[0]?.[0].details).toEqual({
            region: "europe/germany",
            restart: false,
          });
        if (id === "clean") expect(audit.mock.calls[0]?.[0].details).toEqual({ target: "osm" });
      } finally {
        await app.close();
      }
    });

    it.each([undefined, null])("executes a parameterless raw %j route payload", async (raw) => {
      enqueue.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        const response = await app.inject({
          method: "POST",
          url: "/admin/operations/download-fonts/run",
          ...(raw === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, payload: "null" }),
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        expect(payload).toEqual({ operation: "download-fonts", version: 1, input: {} });
        await handleDataOperationJob(dataCtx(payload));
        expect(runAdminOperationMock.mock.calls.map((call) => call[1])).toEqual([
          { kind: "download-fonts" },
        ]);
      } finally {
        await app.close();
      }
    });

    it("rejects extra keys and transformed-array forgeries before enqueue or execution", async () => {
      enqueue.mockClear();
      runAdminOperationMock.mockClear();
      const app = Fastify();
      await app.register(adminOperationsRoute);
      try {
        for (const input of [{ countries: ["DE"] }, { argv: ["--privileged"] }]) {
          const response = await app.inject({
            method: "POST",
            url: "/admin/operations/update/run",
            payload: input,
          });
          expect(response.statusCode).toBe(400);
          await expect(
            handleDataOperationJob(dataCtx({ operation: "update", version: 2, input })),
          ).rejects.toThrow(/Invalid input/);
        }
        expect(enqueue).not.toHaveBeenCalled();
        expect(runAdminOperationMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it("requires a preview digest for new updates and prevents fresh version 1 jobs", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(dataCtx({ operation: "update", version: 2, input: {} })),
      ).rejects.toThrow("preview digest");
      await expect(
        handleDataOperationJob(dataCtx({ operation: "update", version: 1, input: {} })),
      ).rejects.toThrow("catalog version");
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });

    it("re-validates the stored input before submitting", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(
          dataCtx({ operation: "overture-conflate", version: 1, input: { region: "../etc" } }),
        ),
      ).rejects.toThrow(/region/);
      await expect(
        handleDataOperationJob(dataCtx({ operation: "search-index-build", version: 1, input: {} })),
      ).rejects.toThrow(/region/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });

    it("rejects conflation jobs of another catalog version and forwards both modes exactly", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(
          dataCtx({
            operation: "overture-conflate",
            version: 2,
            input: { region: "europe/germany", restart: true },
          }),
        ),
      ).rejects.toThrow(/catalog version 2; current is 1/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
      for (const restart of [false, true]) {
        const ctx = dataCtx({
          operation: "overture-conflate",
          version: 1,
          input: { region: "europe/germany", restart },
        });
        await handleDataOperationJob(ctx);
        expect(runAdminOperationMock).toHaveBeenLastCalledWith(ctx, {
          kind: "overture-conflate",
          region: "europe/germany",
          ...(restart ? { restart: true } : {}),
        });
      }
    });

    it("rejects unknown operations and stale catalog versions", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(dataCtx({ operation: "rm-rf", version: 1, input: {} })),
      ).rejects.toThrow("Unsupported data operation: rm-rf");
      await expect(
        handleDataOperationJob(dataCtx({ operation: "link", version: 99, input: {} })),
      ).rejects.toThrow(/catalog version 99; current is 1/);
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });

    it("does not forward caller URL, output path, argv, or environment for API-key generation", async () => {
      runAdminOperationMock.mockClear();
      await expect(
        handleDataOperationJob(
          dataCtx({
            operation: "generate-api-keys",
            version: 1,
            input: {
              repoUrl: "https://attacker.example/catalog.git",
              output: "/tmp/attacker",
              argv: ["--output", "/etc/passwd"],
              environment: { NODE_OPTIONS: "--require=/tmp/payload" },
            },
          }),
        ),
      ).rejects.toThrow();
      expect(runAdminOperationMock).not.toHaveBeenCalled();

      const ctx = dataCtx({ operation: "generate-api-keys", version: 1, input: {} });
      await expect(handleDataOperationJob(ctx)).rejects.toThrow();
      expect(runAdminOperationMock).not.toHaveBeenCalled();
    });
  });
});
