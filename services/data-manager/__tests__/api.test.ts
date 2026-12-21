import { transitSourceRevision } from "../src/transit-sources.js";

vi.mock("../src/jobs/execution/local.js", () => ({
  runLocalDataExecution: async (_input: unknown, run: () => Promise<unknown>) => run(),
  startLocalDataExecution: async (_input: unknown, run: () => Promise<unknown>) => ({
    status: {},
    completion: run(),
  }),
}));

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SafeDownloadOptions } from "@openmapx/core/http/safe-download";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerApi } from "../src/api.js";
import { createDataExecutionReceiver } from "../src/jobs/execution/receiver.js";
import type { DataExecutionRuntime } from "../src/jobs/execution/runtime.js";
import { DataConfigurationMaintenanceBusy } from "../src/jobs/execution/store.js";
import { resolveOperationsProfile } from "../src/jobs/transitous/operations-profile.js";
import { OperatorFeedRelayStore } from "../src/jobs/transitous/operator-feed-relay.js";
import { authenticateAs, TEST_CALLER_TOKENS } from "./helpers/authenticated-app.js";
import { dataReceipt, receiverFixture } from "./helpers/execution-receiver.js";

vi.mock("../src/jobs/download-osm.js", () => ({
  downloadOsm: vi.fn(),
}));

const mockInspectOvertureRecovery = vi.hoisted(() =>
  vi.fn(async (_sql: unknown, _dataDir: string, region: string) => {
    const action = { allowed: false, reason: "fixture" };
    return {
      region,
      busy: false,
      osmAvailable: false,
      downloadedRelease: null,
      installedRelease: null,
      actions: {
        "overture-pull": action,
        "overture-ingest": action,
        "overture-extract": action,
        "overture-conflate": action,
        "overture-restart": action,
      },
    };
  }),
);

vi.mock("../src/jobs/overture/recovery.js", async (original) => ({
  ...(await original<typeof import("../src/jobs/overture/recovery.js")>()),
  inspectOvertureRecovery: mockInspectOvertureRecovery,
}));

describe("data-manager API", () => {
  let fixtureRoot: string;
  let apps: FastifyInstance[];

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "openmapx-dm-api-"));
    apps = [];
  });

  afterEach(async () => {
    try {
      await Promise.all(apps.map((app) => app.close()));
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  function createTestApp(): FastifyInstance {
    const app = authenticateAs(Fastify());
    apps.push(app);
    return app;
  }

  function createDataDir(): string {
    const dataDir = join(fixtureRoot, "data");
    mkdirSync(dataDir);
    return dataDir;
  }

  function sourceCatalog(dataDir: string): void {
    const feedsDir = join(dataDir, ".transitous-catalog", "feeds");
    const gitDir = join(dataDir, ".transitous-catalog", ".git");
    mkdirSync(feedsDir, { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(
      join(feedsDir, "de.json"),
      JSON.stringify({
        sources: [{ name: "catalog-feed", url: "https://catalog.example/feed.zip" }],
      }),
    );
  }

  it("limits the applied update preview to both host and worker authorization", async () => {
    const app = createTestApp(),
      dataDir = createDataDir();
    vi.stubEnv("OPENMAPX_ALLOWED_COUNTRIES", "DE,FR");
    vi.stubEnv("OPENMAPX_ALLOWED_REGIONS", "europe/germany");
    try {
      registerApi(app, {
        dataDir,
        configurationInfraDir: fixtureRoot,
        operationsPolicy: resolveOperationsProfile({ countries: ["de", "at"] }),
      });
      const response = await app.inject({ method: "GET", url: "/datasets/update-facts" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        applied: null,
        allowedRegions: ["europe/germany"],
        allowedCountries: ["DE"],
        existingExtracts: [],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("GET /datasets returns empty list when no state", async () => {
    const app = createTestApp();
    registerApi(app, { dataDir: join(fixtureRoot, "data") });
    const res = await app.inject({ method: "GET", url: "/datasets" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ datasets: [] });
  });

  it("GET /status returns service status", async () => {
    const app = createTestApp();
    registerApi(app, { dataDir: join(fixtureRoot, "data") });
    const res = await app.inject({ method: "GET", url: "/status" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.uptime).toBeGreaterThanOrEqual(0);
  });

  it("GET /status returns 503 until mandatory startup has completed", async () => {
    const app = createTestApp();
    registerApi(app, {
      dataDir: join(fixtureRoot, "data"),
      readiness: () => ({ status: "starting", phase: "job-reconciliation" }),
    });

    const res = await app.inject({ method: "GET", url: "/status" });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      ok: false,
      status: "starting",
      phase: "job-reconciliation",
    });
  });

  it("GET /live remains a liveness-only probe while readiness is false", async () => {
    const app = createTestApp();
    registerApi(app, {
      dataDir: join(fixtureRoot, "data"),
      readiness: () => ({ status: "failed", phase: "job-reconciliation" }),
    });

    const res = await app.inject({ method: "GET", url: "/live" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("streams a relay capability once with private response headers", async () => {
    const dataDir = createDataDir();
    const relay = new OperatorFeedRelayStore({
      download: async (options: SafeDownloadOptions) => {
        writeFileSync(options.destination, "operator archive");
        return {
          bytesWritten: 16,
          contentType: "application/zip",
          finalUrl: options.url,
        };
      },
    });
    const registration = relay.register({
      runId: "run-route",
      sourceId: "operator:de:route",
      remoteUrl: new URL("https://operator.example/feed.zip"),
    });
    const app = createTestApp();
    registerApi(app, { dataDir, operatorFeedRelay: relay });

    const first = await app.inject({ method: "GET", url: registration.url.pathname });
    const second = await app.inject({ method: "GET", url: registration.url.pathname });

    expect(first.statusCode).toBe(200);
    expect(first.body).toBe("operator archive");
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.headers.pragma).toBe("no-cache");
    expect(first.headers["referrer-policy"]).toBe("no-referrer");
    expect(second.statusCode).toBe(410);
    expect(second.body).not.toContain("operator.example");
    await relay.endRun("run-route");
  });

  it("GET /search-index/status returns 404 when no snapshot is published", async () => {
    const app = createTestApp();
    const unsafe = vi.fn().mockResolvedValue([{ exists: false }]);
    registerApi(app, {
      dataDir: join(fixtureRoot, "data"),
      searchIndexSql: { unsafe, reserve: vi.fn() } as never,
    });
    const res = await app.inject({ method: "GET", url: "/search-index/status" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "osm_search index not built" });
  });

  it("continues an observer through running unknown publication without canceling its worker", async () => {
    const status = dataReceipt({
        kind: "transit-maintenance",
        status: "running",
        publication: "unknown",
      }),
      inspect = vi
        .fn()
        .mockResolvedValueOnce(status)
        .mockResolvedValueOnce({ ...status, status: "succeeded", publication: "committed" }),
      cancel = vi.fn(),
      app = createTestApp();
    registerApi(app, {
      dataDir: createDataDir(),
      executionReceiver: receiverFixture({
        admitMaintenance: async () => status,
        inspect,
        requestCancel: cancel,
      }),
    });
    const response = await app.inject({ method: "POST", url: "/transit/restart-motis" });
    expect(response.statusCode).toBe(200);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(response.json()).toEqual({ ok: true, status: "restart-initiated" });
    expect(cancel).not.toHaveBeenCalled();
  });

  it("refuses a MOTIS restart in the error envelope when no durable receiver is wired", async () => {
    const app = createTestApp();
    registerApi(app, { dataDir: createDataDir() });
    const response = await app.inject({ method: "POST", url: "/transit/restart-motis" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: "Durable data receiver is unavailable",
      code: "DATA_RECEIVER_UNAVAILABLE",
    });
  });

  it("GET /notable-places/status returns 404 until a first snapshot is published", async () => {
    const app = createTestApp();
    const unsafe = vi.fn().mockResolvedValue([{ exists: false }]);
    registerApi(app, {
      dataDir: join(fixtureRoot, "data"),
      searchIndexSql: { unsafe, reserve: vi.fn() } as never,
    });
    const res = await app.inject({ method: "GET", url: "/notable-places/status" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "notable_places index not built" });
  });

  it("POST /datasets/reload reloads state from disk", async () => {
    const dataDir = createDataDir();
    const app = createTestApp();
    registerApi(app, { dataDir });

    writeFileSync(
      join(dataDir, ".data-manager-state.json"),
      JSON.stringify({
        version: 1,
        datasets: [
          {
            type: "osm-pbf",
            id: "europe-germany",
            sizeBytes: 123,
            downloadedAt: "2026-01-01T00:00:00.000Z",
            path: "/data/osm/europe-germany.osm.pbf",
          },
        ],
      }),
      "utf-8",
    );

    const reloadRes = await app.inject({ method: "POST", url: "/datasets/reload" });
    expect(reloadRes.statusCode).toBe(200);
    expect(JSON.parse(reloadRes.body)).toEqual({ ok: true, datasets: 1 });

    const datasetsRes = await app.inject({ method: "GET", url: "/datasets" });
    expect(datasetsRes.statusCode).toBe(200);
    expect(JSON.parse(datasetsRes.body)).toEqual({
      datasets: [
        {
          type: "osm-pbf",
          id: "europe-germany",
          sizeBytes: 123,
          downloadedAt: "2026-01-01T00:00:00.000Z",
          path: "/data/osm/europe-germany.osm.pbf",
        },
      ],
    });
  });

  it("returns 409 without changing the overlay while another data job holds admission", async () => {
    const dataDir = createDataDir();
    sourceCatalog(dataDir);
    const overlayPath = join(dataDir, "overrides", "feeds-overlay.json");
    const admitLocal = vi.fn(async () => {
      throw new DataConfigurationMaintenanceBusy();
    });
    const app = createTestApp();
    registerApi(app, { dataDir, executionReceiver: receiverFixture({ admitLocal }) });
    const res = await app.inject({
      method: "POST",
      url: "/transit/sources",
      payload: {
        region: "de",
        name: "operator-feed",
        expectedSourceRevision: transitSourceRevision({
          catalogDir: join(dataDir, ".transitous-catalog"),
          overlayPath: join(dataDir, "overrides/feeds-overlay.json"),
        }),
        url: "https://operator.example/feed.zip",
        license: { spdxIdentifier: "CC-BY-4.0", attribution: "Operator" },
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: "Another data job is running. Try again when it finishes.",
      code: "IN_FLIGHT",
      existingJobId: null,
    });
    expect(existsSync(overlayPath)).toBe(false);
  });

  describe("refused transit-source reads and changes", () => {
    const revision = (dataDir: string) =>
      transitSourceRevision({
        catalogDir: join(dataDir, ".transitous-catalog"),
        overlayPath: join(dataDir, "overrides/feeds-overlay.json"),
      });
    const operatorFeed = {
      name: "operator-feed",
      url: "https://operator.example/feed.zip",
      license: { spdxIdentifier: "CC-BY-4.0", attribution: "Operator" },
    };

    it.each([
      {
        label: "a stale source revision",
        request: () => ({
          method: "POST" as const,
          url: "/transit/sources",
          payload: { ...operatorFeed, region: "de", expectedSourceRevision: "a".repeat(64) },
        }),
        status: 409,
        body: { error: "Desired transit sources changed. Refresh before applying." },
      },
      {
        label: "a region outside the country scope",
        request: (dataDir: string) => ({
          method: "POST" as const,
          url: "/transit/sources",
          payload: { ...operatorFeed, region: "fr", expectedSourceRevision: revision(dataDir) },
        }),
        status: 400,
        body: {
          error:
            "Region fr is outside the configured country scope (de); the pipeline would never import this source",
        },
      },
      {
        label: "removing an unknown operator source",
        request: (dataDir: string) => ({
          method: "DELETE" as const,
          url: "/transit/sources/operator:de:missing",
          payload: { expectedSourceRevision: revision(dataDir) },
        }),
        status: 404,
        body: { error: "Operator source operator:de:missing not found" },
      },
      {
        label: "disabling an unknown source",
        request: (dataDir: string) => ({
          method: "POST" as const,
          url: "/transit/sources/missing/disable",
          payload: { expectedSourceRevision: revision(dataDir) },
        }),
        status: 404,
        body: { error: "Transit source missing not found" },
      },
    ])("refuses $label without admitting work", async ({ request, status, body }) => {
      const dataDir = createDataDir();
      sourceCatalog(dataDir);
      const admitLocal = vi.fn();
      const app = createTestApp();
      registerApi(app, {
        dataDir,
        operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
        executionReceiver: receiverFixture({ admitLocal }),
      });
      const res = await app.inject(request(dataDir));
      expect(res.statusCode, res.body).toBe(status);
      expect(res.json()).toEqual(body);
      expect(admitLocal).not.toHaveBeenCalled();
    });

    it("answers an unexpected admission failure with a fixed text and logs it", async () => {
      const dataDir = createDataDir();
      sourceCatalog(dataDir);
      const logLines: string[] = [];
      const app = authenticateAs(
        Fastify({
          logger: { level: "error", stream: { write: (line: string) => logLines.push(line) } },
        }),
      );
      apps.push(app);
      registerApi(app, {
        dataDir,
        operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
        executionReceiver: receiverFixture({
          admitLocal: async () => {
            throw new Error("Execution store unavailable");
          },
        }),
      });
      const res = await app.inject({
        method: "POST",
        url: "/transit/sources",
        payload: { ...operatorFeed, region: "de", expectedSourceRevision: revision(dataDir) },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Transit source request failed" });
      const logged = logLines
        .map((line) => JSON.parse(line) as { msg?: string; err?: { message?: string } })
        .find((entry) => entry.msg === "transit-sources: request failed");
      expect(logged?.err?.message).toBe("Execution store unavailable");
    });

    it("refuses a source change without a durable receiver in the error envelope", async () => {
      const dataDir = createDataDir();
      sourceCatalog(dataDir);
      const app = createTestApp();
      registerApi(app, {
        dataDir,
        operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
      });
      const res = await app.inject({
        method: "POST",
        url: "/transit/sources",
        payload: { ...operatorFeed, region: "de", expectedSourceRevision: revision(dataDir) },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: "Durable data receiver is unavailable" });
    });

    it("answers 409 for the pinned catalog while it is unavailable", async () => {
      const app = createTestApp();
      registerApi(app, { dataDir: createDataDir() });
      const res = await app.inject({ method: "GET", url: "/transit/catalog" });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: "Pinned Transitous catalog is unavailable" });
    });
  });

  it("rejects oversized source metadata before admitting work", async () => {
    const dataDir = createDataDir();
    sourceCatalog(dataDir);
    const admitLocal = vi.fn();
    const app = createTestApp();
    registerApi(app, { dataDir, executionReceiver: receiverFixture({ admitLocal }) });
    const response = await app.inject({
      method: "POST",
      url: "/transit/sources",
      payload: {
        region: "de",
        name: "bounded",
        url: "https://operator.example/feed.zip",
        license: { spdxIdentifier: "CC0-1.0", attribution: "ü".repeat(8192) },
        expectedSourceRevision: transitSourceRevision({
          catalogDir: join(dataDir, ".transitous-catalog"),
          overlayPath: join(dataDir, "overrides/feeds-overlay.json"),
        }),
      },
    });
    expect(response.statusCode, response.body).toBe(413);
    expect(admitLocal).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, "overrides/feeds-overlay.json"))).toBe(false);
  });
  it("answers with the admitted sync's job and leaves the overlay to its worker", async () => {
    const dataDir = createDataDir();
    sourceCatalog(dataDir);
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "transit-sync" }));
    const app = createTestApp();
    registerApi(app, { dataDir, executionReceiver: receiverFixture({ admitLocal }) });
    const res = await app.inject({
      method: "POST",
      url: "/transit/sources",
      payload: {
        region: "de",
        name: "operator-feed",
        expectedSourceRevision: transitSourceRevision({
          catalogDir: join(dataDir, ".transitous-catalog"),
          overlayPath: join(dataDir, "overrides/feeds-overlay.json"),
        }),
        url: "https://operator.example/feed.zip",
        license: { spdxIdentifier: "CC-BY-4.0", attribution: "Operator" },
      },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      jobId: dataReceipt().id,
      sourceId: "operator:de:operator-feed",
      status: "started",
    });
    expect(existsSync(join(dataDir, "overrides/feeds-overlay.json"))).toBe(false);
    expect(admitLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "transit-sync",
        sourceMutation: expect.objectContaining({
          action: "add",
          source: expect.objectContaining({ name: "operator-feed" }),
        }),
      }),
      { trigger: "cli" },
    );
  });

  it.each([
    { countries: "de", label: "a non-array countries value" },
    { countries: ["-x"], label: "a leading-dash country token" },
  ])("POST /transit/sync rejects $label", async ({ countries }) => {
    const dataDir = createDataDir();
    const admitLocal = vi.fn();
    const app = createTestApp();
    registerApi(app, {
      dataDir,
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
      executionReceiver: receiverFixture({ admitLocal }),
    });

    const res = await app.inject({
      method: "POST",
      url: "/transit/sync",
      payload: { countries },
    });

    expect(res.statusCode).toBe(400);
    expect(admitLocal).not.toHaveBeenCalled();
  });

  it.each([{ countries: [] }, { countries: ["de"], freeDiskBytes: 10 ** 15, feedCount: 1 }])(
    "POST /transit/sync/preflight refuses an invalid selection or caller capacity %j",
    async (payload) => {
      const app = createTestApp();
      registerApi(app, {
        dataDir: createDataDir(),
        operationsPolicy: resolveOperationsProfile({ countries: ["de", "at"] }),
      });
      const response = await app.inject({
        method: "POST",
        url: "/transit/sync/preflight",
        payload,
      });
      expect(response.statusCode).toBe(400);
    },
  );

  it("observes an already admitted reviewed intent without replaying an expired preview", async () => {
    const app = createTestApp(),
      status = dataReceipt({ kind: "transit-sync", status: "running", publication: "unknown" }),
      admitLocal = vi.fn(async () => status);
    registerApi(app, {
      dataDir: createDataDir(),
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
      executionReceiver: receiverFixture({
        admitLocal,
        observeReviewedTransit: async () => status,
      }),
    });
    const response = await app.inject({
      method: "POST",
      url: "/transit/sync",
      payload: {
        countries: ["de"],
        preflightId: "00000000-0000-4000-8000-000000000001",
        fingerprint: "a".repeat(64),
        idempotencyKey: "original-intent",
      },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json().jobId).toBe(status.id);
    expect(admitLocal).not.toHaveBeenCalled();
  });

  it("does not disclose private acquisition diagnostics from transit preview failures", async () => {
    const app = createTestApp();
    registerApi(app, {
      dataDir: createDataDir(),
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
    });
    const response = await app.inject({
      method: "POST",
      url: "/transit/sync/preflight",
      payload: { countries: ["de"] },
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("operator-file");
    expect(response.body).not.toContain("synthetic-secret");
  });

  it.each([
    {
      countries: ["de"],
      payload: { countries: ["fr"] },
      error: "Countries outside configured operations profile",
    },
    {
      countries: [],
      payload: {},
      error:
        "No transit selection. Set TRANSITOUS_COUNTRIES or MOTIS_FEED_ALLOW_LIST before syncing.",
    },
  ])("refuses transit sync for $countries", async ({ countries, payload, error }) => {
    const operationsPolicy = resolveOperationsProfile({ countries, allowEmptyRegional: true });
    const admit = vi.fn();
    const app = createTestApp();
    registerApi(app, {
      dataDir: createDataDir(),
      operationsPolicy,
      // The real receiver applies the operations profile before admitting anything.
      executionReceiver: createDataExecutionReceiver({
        runtime: { admit } as unknown as DataExecutionRuntime,
        installation: {} as never,
        configurationFence: {} as never,
        dispatcher: {} as never,
        operationsPolicy,
      }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/transit/sync",
      payload,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      error,
      code: "OUTSIDE_OPERATIONS_PROFILE",
    });
    expect(admit).not.toHaveBeenCalled();
  });

  it("POST /transit/sync starts an in-scope country", async () => {
    const dataDir = createDataDir();
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "transit-sync" }));
    const app = createTestApp();
    registerApi(app, {
      dataDir,
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
      executionReceiver: receiverFixture({ admitLocal }),
    });

    const res = await app.inject({
      method: "POST",
      url: "/transit/sync",
      headers: { authorization: `Bearer ${TEST_CALLER_TOKENS.api}` },
      payload: {
        countries: ["DE"],
        idempotencyKey: "transit-test-key",
        triggeredByUserId: "synthetic-user",
      },
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, jobId: dataReceipt().id, status: "started" });
    expect(admitLocal).toHaveBeenCalledWith(
      { kind: "transit-sync", countries: ["DE"] },
      { idempotencyKey: "transit-test-key", trigger: "api", triggeredByUserId: "synthetic-user" },
    );
  });

  it("refuses an administrator named by a caller other than the API", async () => {
    const admitLocal = vi.fn(async () => dataReceipt({ kind: "transit-sync" }));
    const app = createTestApp();
    registerApi(app, {
      dataDir: createDataDir(),
      operationsPolicy: resolveOperationsProfile({ countries: ["de"] }),
      executionReceiver: receiverFixture({ admitLocal }),
    });

    const res = await app.inject({
      method: "POST",
      url: "/transit/sync",
      payload: { countries: ["DE"], triggeredByUserId: "synthetic-user" },
    });

    expect(res.statusCode).toBe(403);
    expect(admitLocal).not.toHaveBeenCalled();
  });

  it.each(["../etc", "Europe/Germany"])(
    "GET /overture/recovery rejects an invalid region: %s",
    async (region) => {
      mockInspectOvertureRecovery.mockClear();
      const app = createTestApp();
      registerApi(app, { dataDir: createDataDir() });

      const res = await app.inject({
        method: "GET",
        url: "/overture/recovery",
        query: { region },
      });

      expect(res.statusCode).toBe(400);
      expect(mockInspectOvertureRecovery).not.toHaveBeenCalled();
    },
  );

  it.each(["europe/germany/berlin", "planet"])(
    "GET /overture/recovery accepts a valid region: %s",
    async (region) => {
      mockInspectOvertureRecovery.mockClear();
      const app = createTestApp();
      const dataDir = createDataDir();
      registerApi(app, { dataDir });

      const res = await app.inject({
        method: "GET",
        url: "/overture/recovery",
        query: { region },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ region });
      expect(mockInspectOvertureRecovery).toHaveBeenCalledWith(expect.anything(), dataDir, region);
    },
  );

  it("POST /link rejects a plan entry with a traversing targetFilename", async () => {
    const dataDir = createDataDir();
    const app = createTestApp();
    registerApi(app, { dataDir });

    const res = await app.inject({
      method: "POST",
      url: "/link",
      payload: {
        plan: [
          {
            source: "src",
            target: "tgt",
            consumerService: "svc",
            dataType: "osm-pbf",
            targetFilename: "../evil",
          },
        ],
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it("POST /link rejects a plan entry with a traversing dataType", async () => {
    const dataDir = createDataDir();
    const app = createTestApp();
    registerApi(app, { dataDir });

    const res = await app.inject({
      method: "POST",
      url: "/link",
      payload: {
        plan: [
          {
            source: "src",
            target: "tgt",
            consumerService: "svc",
            dataType: "../evil",
          },
        ],
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it("POST /link rejects a body without a plan array", async () => {
    const dataDir = createDataDir();
    const app = createTestApp();
    registerApi(app, { dataDir });

    const res = await app.inject({ method: "POST", url: "/link", payload: {} });

    expect(res.statusCode).toBe(400);
  });

  it("POST /link rejects unknown top-level properties", async () => {
    const dataDir = createDataDir();
    const app = createTestApp();
    registerApi(app, { dataDir });

    const res = await app.inject({
      method: "POST",
      url: "/link",
      payload: { plan: [], rootDir: "/etc" },
    });

    expect(res.statusCode).toBe(400);
  });

  it("POST /link refuses an unnamed plan and links nothing without the durable receiver", async () => {
    const dataDir = createDataDir();
    mkdirSync(join(dataDir, "osm"), { recursive: true });
    writeFileSync(join(dataDir, "osm", "planet.osm.pbf"), "PBF");
    const app = createTestApp();
    registerApi(app, { dataDir });
    const plan = [
      {
        source: "data/osm",
        target: "data/valhalla/osm-pbf",
        consumerService: "valhalla",
        dataType: "osm-pbf",
      },
    ];
    const deadline = Date.now() + 60_000;
    const named = {
      operationKey: createControlRootOperationKey({ notAfter: deadline, nonce: randomBytes(16) }),
      requestedDeadlineAt: deadline,
      revisionId: `cfg1_${"a".repeat(43)}`,
      plan,
      prune: true,
    };

    for (const unnamed of [{ plan }, { ...named, operationKey: undefined }]) {
      const res = await app.inject({ method: "POST", url: "/link", payload: unnamed });
      expect(res.statusCode).toBe(400);
    }
    // The plan is only ever applied as a durable data execution.
    const res = await app.inject({ method: "POST", url: "/link", payload: named });
    expect(res.statusCode, res.body).toBe(503);
    expect(existsSync(join(dataDir, "valhalla"))).toBe(false);
  });
});
