import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

const runCliMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const runAdminOperationMock = vi.hoisted(() =>
  vi
    .fn()
    .mockImplementation(async (_ctx, operation) =>
      "backupId" in operation
        ? { backupId: operation.backupId }
        : { completed: true, resourceId: operation.regionId ?? operation.dataTypeId },
    ),
);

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
vi.mock("../admin-job-ops", () => ({
  executeAdminJobOperation: runAdminOperationMock,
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

const enqueue = vi.fn().mockResolvedValue("queued-job");
const audit = vi.fn();
vi.mock("../job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => enqueue(...args),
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
          kind: "data.update",
          regionId: "europe/germany",
          countryCodes: ["DE", "AT"],
          failFast: true,
        },
      ],
      [{ countries: "  , " }, { kind: "data.update" }],
      [{}, { kind: "data.update" }],
    ])("executes actual update route payload %j exactly once", async (raw, effect) => {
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
          payload: raw,
        });
        expect(response.statusCode).toBe(200);
        const payload = enqueue.mock.calls[0]?.[1];
        const ctx = dataCtx(payload);
        await handleDataOperationJob(ctx);
        expect(runAdminOperationMock.mock.calls).toEqual([[ctx, effect, "admin-job.data.update"]]);
        expect(payload).toEqual({ operation: "update", version: 1, input: raw });
        expect(audit.mock.calls[0]?.[0].details).toEqual(preview.json().input);
      } finally {
        await app.close();
      }
    });

    it.each([
      ["download-osm", { region: "  " }, { kind: "data.downloadOsm" }],
      [
        "convert-overpass",
        { region: " europe/germany " },
        { kind: "data.convertOverpass", regionId: "europe/germany" },
      ],
      ["clean", { target: " osm " }, { kind: "data.clean", dataTypeId: "osm" }],
      [
        "overture-sync",
        { region: " europe/germany " },
        { kind: "data.overtureSync", regionId: "europe/germany" },
      ],
      [
        "overture-conflate",
        { region: " europe/germany " },
        { kind: "data.overtureConflate", regionId: "europe/germany" },
      ],
      [
        "search-index-build",
        { region: " europe/germany " },
        { kind: "data.searchIndexBuild", regionId: "europe/germany" },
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
        expect(runAdminOperationMock.mock.calls).toEqual([[ctx, effect, `admin-job.data.${id}`]]);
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
          { kind: "data.downloadFonts" },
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
            handleDataOperationJob(dataCtx({ operation: "update", version: 1, input })),
          ).rejects.toThrow(/Invalid input/);
        }
        expect(enqueue).not.toHaveBeenCalled();
        expect(runAdminOperationMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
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
        expect(runAdminOperationMock).toHaveBeenLastCalledWith(
          ctx,
          {
            kind: "data.overtureConflate",
            regionId: "europe/germany",
            ...(restart ? { restart: true } : {}),
          },
          "admin-job.data.overture-conflate",
        );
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
