import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeControlInstallation,
  type LeaseStore,
  openControlInstallation,
  openLeaseStore,
} from "@openmapx/core/build-artifacts";
import {
  OPS_ENVELOPE_SCHEMAS,
  OPS_PUBLIC_ERROR_MESSAGES,
  type OpsOperation,
  type OpsResourcePolicy,
  opsOperationFingerprint,
  parseControlRootOperationKey,
  parseOpsResult,
} from "@openmapx/core/ops";
import { assert, describe, expect, it, vi } from "vitest";
import { ownedServiceHost } from "./__fixtures__/owned-service-host";
import {
  buildControlTestServer as buildOpsAgentServer,
  controlTestKey,
} from "./__fixtures__/server";
import { createAdministrativeRuntime } from "./administrative-runtime";
import { BACKUP_STREAM_SOCKET_IDLE_MS, BackupClaims } from "./backup-claims";
import { BackupStreams } from "./backup-streams/store";
import { createDockerRuntime } from "./docker-runtime";
import { createUnavailableRuntime } from "./runtime";
import {
  type BuildOpsAgentServerOptions,
  buildOpsAgentServer as buildActualOpsAgentServer,
  type OpsAuditEvent,
} from "./server";

// The real maintenance runtime, with each one the server builds kept for the
// tests that check what the server gives it.
const maintenanceRuntimes = vi.hoisted(
  () =>
    [] as Array<{
      deps: import("./maintenance-runtime").MaintenanceRuntimeDeps;
      runtime: import("./maintenance-runtime").MaintenanceRuntime;
    }>,
);
vi.mock("./maintenance-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./maintenance-runtime")>();
  return {
    ...actual,
    createMaintenanceRuntime: (deps: import("./maintenance-runtime").MaintenanceRuntimeDeps) => {
      const runtime = actual.createMaintenanceRuntime(deps);
      maintenanceRuntimes.push({ deps, runtime });
      return runtime;
    },
  };
});

// A handoff the agent reports as pending while a test sets it.
const pendingHandoff = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("./maintenance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./maintenance")>();
  return {
    ...actual,
    pendingHandoffs: (...args: Parameters<typeof actual.pendingHandoffs>) =>
      pendingHandoff.id === null
        ? actual.pendingHandoffs(...args)
        : new Set([...actual.pendingHandoffs(...args), pendingHandoff.id]),
  };
});

const apiToken = Buffer.alloc(32, 1).toString("base64url");
const dataManagerToken = Buffer.alloc(32, 2).toString("base64url");
const baseTime = Date.now();
const nowIso = new Date(baseTime).toISOString();
const testDeadlineAt = baseTime + 4 * 3600_000;
const key = (label: string, deadlineAt = testDeadlineAt) => {
  try {
    parseControlRootOperationKey(label);
    return label;
  } catch {
    return controlTestKey(label, deadlineAt);
  }
};
const allowAll: OpsResourcePolicy = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowPreparedRun: () => true,
  allowCandidate: () => true,
  allowRegion: () => true,
  allowDataType: () => true,
  allowTrustedRevision: () => true,
};

function envelope(
  operation: OpsOperation | Record<string, unknown>,
  requestId = "ops1_0123456789abcdef",
  operationKey = key("opk1_0123456789abcdef"),
  issuedAt = nowIso,
  expiresAt = new Date(baseTime + 20_000).toISOString(),
) {
  let rootKey: string;
  try {
    parseControlRootOperationKey(operationKey);
    rootKey = operationKey;
  } catch {
    rootKey = key(operationKey);
  }
  return {
    version: 1,
    requestId,
    operationKey: rootKey,
    issuedAt,
    expiresAt,
    operation,
    execution: { requestedDeadlineAt: testDeadlineAt },
  };
}

function auth(token: string) {
  return { authorization: `Bearer ${token}`, "x-ops-protocol-version": "1" };
}

describe("ops-agent request boundary", () => {
  it("reports health without privacy backup collector evidence", async () => {
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
    });
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toEqual({ ok: true });
    await app.close();
  });

  it("authenticates and resolves role before operation validation or dispatch", async () => {
    const dispatch = vi.fn();
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      now: () => new Date(nowIso),
      dispatch,
    });
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: auth("not-a-token"),
      payload: { command: "docker", args: ["ps"] },
    });
    expect(unauthenticated.statusCode).toBe(401);

    const wrongRole = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: auth(apiToken),
      payload: envelope({ kind: "motis.primary.restart", command: "docker" }),
    });
    expect(wrongRole.statusCode).toBe(403);
    expect(wrongRole.json().error.class).toBe("authorization");
    expect(dispatch).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects unknown fields, stale/future/duplicate requests, and excessive bodies", async () => {
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      now: () => new Date(nowIso),
      bodyLimit: 512,
      dispatch: async () => ({ reachable: true }),
    });
    for (const [payload, errorClass] of [
      [envelope({ kind: "docker.status", args: [] }), "validation"],
      [
        envelope(
          { kind: "docker.status" },
          "ops1_stale00000000000",
          key("opk1_stale00000000000"),
          new Date(baseTime - 30_000).toISOString(),
          new Date(baseTime - 1).toISOString(),
        ),
        "stale",
      ],
      [
        envelope(
          { kind: "docker.status" },
          "ops1_future0000000000",
          key("opk1_future0000000000"),
          new Date(baseTime + 6_000).toISOString(),
        ),
        "future",
      ],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.class).toBe(errorClass);
    }

    const valid = envelope({ kind: "docker.status" }, "ops1_replay0000000000");
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/v1/operations",
          headers: auth(apiToken),
          payload: valid,
        })
      ).statusCode,
    ).toBe(200);
    const replay = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: auth(apiToken),
      payload: valid,
    });
    expect(replay.statusCode).toBe(409);
    expect(replay.json().error.class).toBe("replay");

    const oversized = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: { ...auth(apiToken), "content-type": "application/json" },
      payload: JSON.stringify({ padding: "x".repeat(1_000) }),
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json().error.class).toBe("validation");
    await app.close();
  });

  it("emits only structured audit fields and redacts runtime failures", async () => {
    const events: OpsAuditEvent[] = [];
    const secret = `${apiToken} docker argv http://ops-agent:4300`;
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      now: () => new Date(nowIso),
      audit: (event) => events.push(event),
      dispatch: async () => {
        throw new Error(secret);
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: auth(apiToken),
      payload: envelope({ kind: "docker.status" }),
    });
    expect(response.statusCode).toBe(500);
    expect(response.json().error).toEqual({ class: "runtime", message: "Operation failed" });
    expect(events).toEqual([
      expect.objectContaining({
        role: "api",
        kind: "docker.status",
        resourceId: "docker.status",
        result: "error",
        errorClass: "runtime",
      }),
    ]);
    const [event] = events;
    assert.isDefined(event);
    expect(Object.keys(event).sort()).toEqual(
      ["durationMs", "errorClass", "kind", "resourceId", "result", "role"].sort(),
    );
    expect(JSON.stringify({ events, response: response.json() })).not.toContain(secret);
    await app.close();
  });

  it("requires distinct role credentials and fails closed on resource authorization", async () => {
    expect(() =>
      buildActualOpsAgentServer({
        tokens: { api: apiToken, "data-manager": apiToken },
      }),
    ).toThrow("distinct");
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: {},
      now: () => new Date(nowIso),
      dispatch: vi.fn(),
    });
    const denied = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: auth(apiToken),
      payload: envelope({ kind: "service.restart", serviceId: "motis" }),
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.class).toBe("authorization");
    await app.close();
  });
});

describe("ops-agent backup stream route", () => {
  it("gives the backup stream route a sixty-minute socket idle timeout", async () => {
    const claims = new BackupClaims();
    const app = buildActualOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      backupStreams: new BackupStreams({ apiToken, claims }),
    });
    const setTimeout = vi.spyOn(Socket.prototype, "setTimeout");
    try {
      const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(
        `${baseUrl}/v1/backup-streams/0193a8f2-7c4e-4d21-9b3f-5e8a1c2d4f60`,
      );
      expect(response.status).toBe(401);
      expect(setTimeout).toHaveBeenCalledWith(BACKUP_STREAM_SOCKET_IDLE_MS);
      setTimeout.mockClear();
      await fetch(`${baseUrl}/v1/operations`, { method: "POST" });
      expect(setTimeout).not.toHaveBeenCalledWith(BACKUP_STREAM_SOCKET_IDLE_MS);
    } finally {
      setTimeout.mockRestore();
      await app.close();
    }
  });

  it("opens a backup stream for the API and serves it once on the agent's route", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "openmapx-server-backup-stream-"));
    try {
      const backup = join(rootDir, "infra", "docker", "backups", "b1");
      mkdirSync(backup, { recursive: true, mode: 0o700 });
      const dump = Buffer.from("PGDMP server test dump\n");
      writeFileSync(join(backup, "postgis__openmapx-pgdata.dump"), dump, { mode: 0o600 });
      writeFileSync(
        join(backup, "manifest.json"),
        JSON.stringify({
          formatVersion: 1,
          instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
          name: "b1",
          createdAt: "2026-12-01T04:00:00.000Z",
          expiresAt: "2026-12-31T04:00:00.000Z",
          scope: "instance",
          labels: {},
          release: null,
          databaseMigration: null,
          keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
          services: [{ id: "postgis", version: "1.0.0" }],
          components: [
            {
              kind: "database",
              service: "postgis",
              volume: "openmapx-pgdata",
              file: "postgis__openmapx-pgdata.dump",
              sizeBytes: dump.length,
              sha256: createHash("sha256").update(dump).digest("hex"),
              postgresUser: "postgres",
              postgresDb: "openmapx",
            },
          ],
        }),
        { mode: 0o600 },
      );
      const recipient = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
      writeFileSync(join(rootDir, "infra", "docker", ".env"), "BACKUP_RECIPIENTS=" + recipient, {
        mode: 0o600,
      });
      const claims = new BackupClaims();
      const streams = new BackupStreams({ apiToken, claims });
      const runtime = createUnavailableRuntime();
      createAdministrativeRuntime(runtime, {
        rootDir,
        backupStreams: streams,
        runFixedCli: vi.fn(),
      });
      const allowBackup = vi.fn(() => true);
      const app = await buildOpsAgentServer({
        tokens: { api: apiToken, "data-manager": dataManagerToken },
        resourcePolicy: { ...allowAll, allowBackup },
        now: () => new Date(nowIso),
        runtime,
        backupStreams: streams,
      });
      try {
        const opened = await app.inject({
          method: "POST",
          url: "/v1/operations",
          headers: auth(apiToken),
          payload: envelope({ kind: "backup.export.open", backupId: "b1" }),
        });
        expect(opened.statusCode).toBe(200);
        expect(allowBackup).toHaveBeenCalledWith("backup.export.open", "b1");
        const { result } = opened.json();
        expect(result).toMatchObject({ execution: "sync", kind: "backup.export.open" });
        const value = parseOpsResult("backup.export.open", result.value);
        expect(value).toMatchObject({ encrypted: true, recipients: [recipient] });
        expect(claims.isClaimed("b1")).toBe(true);
        // While a handoff that may replace the agent is pending, no read starts.
        pendingHandoff.id = "handoff-1";
        try {
          const draining = await app.inject({
            method: "GET",
            url: `/v1/backup-streams/${value.streamId}`,
            headers: { ...auth(apiToken), "x-openmapx-backup-capability": value.capability },
          });
          expect(draining.statusCode).toBe(503);
        } finally {
          pendingHandoff.id = null;
        }
        expect(claims.isClaimed("b1")).toBe(true);
        const read = await app.inject({
          method: "GET",
          url: `/v1/backup-streams/${value.streamId}`,
          headers: { ...auth(apiToken), "x-openmapx-backup-capability": value.capability },
        });
        expect(read.statusCode).toBe(200);
        expect(read.rawPayload.length).toBe(value.contentLength);
        expect(claims.isClaimed("b1")).toBe(false);
      } finally {
        await app.close();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("gives the maintenance runtime the agent's read claims", async () => {
    const claims = new BackupClaims();
    for (const options of [
      { backupClaims: claims },
      { backupStreams: new BackupStreams({ apiToken, claims }) },
    ]) {
      maintenanceRuntimes.length = 0;
      const app = await buildOpsAgentServer({
        tokens: { api: apiToken, "data-manager": dataManagerToken },
        ...options,
      });
      try {
        expect(maintenanceRuntimes).toHaveLength(1);
        expect(maintenanceRuntimes[0]?.deps.backupClaims).toBe(claims);
      } finally {
        await app.close();
      }
    }
  });

  it("ends every read claim once a release maintenance is prepared, and only then", async () => {
    const claims = new BackupClaims();
    maintenanceRuntimes.length = 0;
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      backupClaims: claims,
    });
    try {
      const built = maintenanceRuntimes[0];
      assert(built);
      const prepared = vi.spyOn(built.runtime.maintenance, "prepare");
      const prepare = (record: { state: string; steps: Array<{ phase: string }> }) => {
        prepared.mockResolvedValueOnce(record as never);
        return built.runtime
          .prepare(
            {
              kind: "configurationMaintenance.prepare",
              maintenanceId: "31111111-1111-4111-8111-111111111111",
            } as never,
            { ownedTargetLease: {}, signal: new AbortController().signal } as never,
          )
          .catch(() => undefined);
      };
      const cancel = vi.fn();
      claims.claim("b1", "export", cancel);
      await prepare({ state: "prepared", steps: [{ phase: "configuration-render" }] });
      await prepare({ state: "settled", steps: [{ phase: "release-handoff" }] });
      expect(cancel).not.toHaveBeenCalled();
      expect(claims.isClaimed("b1")).toBe(true);
      await prepare({ state: "prepared", steps: [{ phase: "release-handoff" }] });
      expect(prepared).toHaveBeenCalledTimes(3);
      expect(cancel).toHaveBeenCalledWith("update");
      expect(claims.isClaimed("b1")).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("serves no backup stream route without the agent's streams", async () => {
    const app = buildActualOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
    });
    const response = await app.inject({
      method: "GET",
      url: "/v1/backup-streams/0193a8f2-7c4e-4d21-9b3f-5e8a1c2d4f60",
      headers: auth(apiToken),
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe("ops-agent lifecycle deadlines", () => {
  it.each([
    ["service.restart", [240_000]],
    ["service.stop", [299_999]],
    ["service.recreate", [240_000, 220_000]],
  ] as const)("allows bounded shutdown and dependency work for %s", async (kind, durations) => {
    const host = await ownedServiceHost();
    const installation = openControlInstallation({
      infraDir: host.infraDir,
      role: "ops-agent",
      serviceIds: host.loaded.map((s) => s.manifest.id),
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(nowIso));
    let aborted = false;
    let started = false;
    const completed: number[] = [];
    const runtime = createDockerRuntime({
      stack: host.stack,
      fileExists: existsSync,
      ownedServices: host.owned,
      loadServices: async () => (await host.loadAuthority()).services,
      execFile: async (file, args, options) => {
        if (args[0] !== "stop" && !args.includes("restart") && !args.includes("up"))
          return host.execFile(file, args, options);
        started = true;
        return new Promise((resolve, reject) => {
          const timers: ReturnType<typeof setTimeout>[] = [];
          const cleanup = () => {
            for (const timer of timers) clearTimeout(timer);
            options.signal.removeEventListener("abort", abort);
          };
          const abort = () => {
            aborted = true;
            cleanup();
            reject(new Error("Contained process failed"));
          };
          options.signal.addEventListener("abort", abort, { once: true });
          timers.push(setTimeout(abort, options.timeout));
          let elapsed = 0;
          for (const duration of durations) {
            elapsed += duration;
            timers.push(
              setTimeout(() => {
                completed.push(duration);
                if (completed.length === durations.length) {
                  cleanup();
                  resolve({ stdout: "", stderr: "" });
                }
              }, elapsed),
            );
          }
        });
      },
    });
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourceClaimer: host.claimer,
      controlInstallation: installation,
      now: () => new Date(nowIso),
      runtime,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: envelope({
          kind,
          serviceId: "motis",
          ...(kind === "service.recreate"
            ? { expectedConfigurationRevisionId: host.initial.revisionId }
            : {}),
        }),
      });
      expect(response.statusCode, response.body).toBe(202);
      const { operationId } = response.json().result;
      await vi.waitFor(() => expect(started).toBe(true));
      await vi.advanceTimersByTimeAsync(durations.reduce((sum, duration) => sum + duration, 0));
      await vi.waitFor(async () => {
        const terminal = (
          await app.inject({
            method: "GET",
            url: `/v1/operations/${operationId}`,
            headers: auth(apiToken),
          })
        ).json().result;
        expect(terminal).toMatchObject({ state: "succeeded", result: { changed: true } });
      });
      expect(aborted).toBe(false);
      expect(completed).toEqual([...durations]);
    } finally {
      await app.close();
      vi.clearAllTimers();
      vi.useRealTimers();
      closeControlInstallation(installation);
      rmSync(host.cleanupRoot, { recursive: true, force: true });
    }
  });

  it.each(["deadline", "cancellation"] as const)(
    "settles lifecycle %s without retrying",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(new Date(nowIso));
      let signal: AbortSignal | undefined;
      const dispatch = vi.fn<NonNullable<BuildOpsAgentServerOptions["dispatch"]>>(
        (_operation, _runtime, context) =>
          new Promise((_resolve, reject) => {
            signal = context.signal;
            context.signal.addEventListener(
              "abort",
              () => reject(new Error("Contained process failed")),
              { once: true },
            );
          }),
      );
      const app = await buildOpsAgentServer({
        tokens: { api: apiToken, "data-manager": dataManagerToken },
        resourcePolicy: allowAll,
        now: () => new Date(nowIso),
        dispatch,
      });
      try {
        const response = await app.inject({
          method: "POST",
          url: "/v1/operations",
          headers: auth(apiToken),
          payload: envelope({ kind: "service.stop", serviceId: "postgis" }),
        });
        expect(response.statusCode, response.body).toBe(202);
        const { operationId, fingerprint } = response.json().result;
        await vi.advanceTimersByTimeAsync(mode === "deadline" ? 629_999 : 1_000);
        expect(signal?.aborted).toBe(false);
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/v1/operations/${operationId}`,
              headers: auth(apiToken),
            })
          ).json().result.state,
        ).toBe("running");
        if (mode === "deadline") await vi.advanceTimersByTimeAsync(1);
        else
          await app.inject({
            method: "DELETE",
            url: `/v1/operations/${operationId}`,
            headers: { ...auth(apiToken), "x-ops-operation-fingerprint": fingerprint },
          });
        expect(signal?.aborted).toBe(true);
        const status = (
          await app.inject({
            method: "GET",
            url: `/v1/operations/${operationId}`,
            headers: auth(apiToken),
          })
        ).json().result;
        expect(status).toMatchObject({
          state: mode === "deadline" ? "timed_out" : "failed",
          errorClass: mode === "deadline" ? "timeout" : "runtime",
        });
        expect(status.result).toBeUndefined();
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );
});

describe("retained execution deadlines", () => {
  it("retains original admission across duplicate, extension attempt and old 30 minute limit", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(nowIso));
    let signal: AbortSignal | undefined;
    let finish!: (x: unknown) => void;
    let calls = 0;
    const records: import("./journal").PersistedOpsJob[][] = [];
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      journal: {
        records: () => [],
        foreignRecords: () => [],
        replace: async (x) => {
          records.push(structuredClone([...x]));
        },
      },
      dispatch: async (_op, _runtime, ctx) => {
        calls++;
        signal = ctx.signal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    try {
      const first = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: {
          ...envelope({ kind: "service.build", serviceId: "valhalla" }),
          execution: { requestedDeadlineAt: Date.now() + 4 * 3600_000 },
        },
      });
      const admitted = first.json().result;
      expect(admitted.deadlineAt).toBe(Date.now() + 4 * 3600_000);
      expect(records.at(-1)?.[0]).toMatchObject({
        admittedAt: Date.now(),
        deadlineAt: admitted.deadlineAt,
        operationFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(signal?.aborted).toBe(false);
      const duplicate = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: {
          ...envelope(
            { kind: "service.build", serviceId: "valhalla" },
            "ops1_duplicateabcdefgh",
            undefined,
            new Date().toISOString(),
            new Date(Date.now() + 20_000).toISOString(),
          ),
          execution: { requestedDeadlineAt: admitted.deadlineAt },
        },
      });
      expect(duplicate.json().result).toMatchObject({
        operationId: admitted.operationId,
        admittedAt: admitted.admittedAt,
        deadlineAt: admitted.deadlineAt,
        fingerprint: admitted.fingerprint,
      });
      const changed = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: {
          ...envelope(
            { kind: "service.build", serviceId: "valhalla" },
            "ops1_changedabcdefghij",
            undefined,
            new Date().toISOString(),
            new Date(Date.now() + 20_000).toISOString(),
          ),
          execution: { requestedDeadlineAt: admitted.deadlineAt + 1 },
        },
      });
      expect(changed.statusCode).toBe(409);
      expect(calls).toBe(1);
    } finally {
      finish?.({ changed: true });
      await vi.advanceTimersByTimeAsync(0);
      await app.close();
      vi.useRealTimers();
    }
  });
  it("persists true expiry intent while unresolved containment stays pending after settlement grace", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(nowIso));
    let signal: AbortSignal | undefined;
    let finish!: (x: unknown) => void;
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      dispatch: async (_o, _r, c) => {
        signal = c.signal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: {
          ...envelope({ kind: "service.build", serviceId: "valhalla" }),
          operationKey: key("expiry", Date.now() + 100),
          execution: { requestedDeadlineAt: Date.now() + 100 },
        },
      });
      const id = response.json().result.operationId;
      await vi.advanceTimersByTimeAsync(30_101);
      expect(signal?.aborted).toBe(true);
      const status = (
        await app.inject({ method: "GET", url: `/v1/operations/${id}`, headers: auth(apiToken) })
      ).json().result;
      expect(status).toMatchObject({
        state: "termination_pending",
        terminationRequestedAt: expect.any(String),
      });
      expect(status.errorClass).toBeUndefined();
    } finally {
      finish?.({ changed: true });
      await vi.advanceTimersByTimeAsync(0);
      await app.close();
      vi.useRealTimers();
    }
  });
  it("rejects an unverified parent header and a lease child from the API before effects", async () => {
    const dispatch = vi.fn();
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      now: () => new Date(nowIso),
      dispatch,
    });
    try {
      const operation = { kind: "service.build" as const, serviceId: "valhalla" };
      const parent = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: { ...auth(apiToken), "x-openmapx-parent-execution": "unverified" },
        payload: envelope(operation, "ops1_parentheaderunverified"),
      });
      expect(parent.statusCode).toBe(403);
      const leaseChild = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: {
          ...envelope(operation, "ops1_leasechildfromapitoken"),
          leaseChild: {
            leaseId: "123e4567-e89b-42d3-a456-426614174000",
            childKey: "123e4567-e89b-42d3-a456-426614174001",
          },
        },
      });
      expect(leaseChild.statusCode).toBe(403);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe("admission after the requested deadline", () => {
  it("records nothing when the deadline passes while the target lease is taken", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openmapx-late-admission-"));
    const store = openLeaseStore({ directory, purpose: "test" });
    const requestedDeadlineAt = baseTime + 60_000;
    let clock = baseTime;
    // Taking the lease is the last step before the job is recorded; the
    // deadline passes meanwhile.
    const leaseStore: LeaseStore = {
      directory: store.directory,
      list: () => store.list(),
      get: (leaseId) => store.get(leaseId),
      update: (change) => {
        clock = requestedDeadlineAt + 1;
        return store.update(change);
      },
    };
    const recorded: unknown[] = [];
    const dispatch = vi.fn(async () => ({ changed: true }));
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      leaseStore,
      now: () => new Date(clock),
      journal: {
        records: () => [],
        foreignRecords: () => [],
        replace: async (jobs) => {
          recorded.push(...jobs);
        },
      },
      dispatch,
    });
    const operation = { kind: "service.stop", serviceId: "alpha" } as const;
    const operationKey = controlTestKey("opk1_lateAdmission0000", requestedDeadlineAt);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: {
          ...envelope(operation, "ops1_lateAdmission0000", operationKey),
          execution: { requestedDeadlineAt },
        },
      });
      expect(response.statusCode).toBe(504);
      expect(response.json().error.class).toBe("timeout");
      expect(recorded).toEqual([]);
      expect(store.list()).toEqual([]);
      expect(dispatch).not.toHaveBeenCalled();
      const lookup = await app.inject({
        method: "GET",
        url: `/v1/operation-keys/${operationKey}`,
        headers: {
          ...auth(apiToken),
          "x-ops-body-fingerprint": opsOperationFingerprint(operation),
        },
      });
      expect(lookup.statusCode).toBe(404);
      expect(lookup.json().error.class).toBe("not_found");
    } finally {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("execution identity at the agent boundary", () => {
  it("clamps an authenticated late API child and keeps a duplicate after expiry immutable", async () => {
    const { opsOperationFingerprint } = await import("@openmapx/core/ops");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(nowIso));
    const operation = { kind: "service.build" as const, serviceId: "valhalla" };
    const operationKey = controlTestKey("opk1_parentBoundChild", Date.now() + 12 * 3600_000);
    const fields = {
      version: 1,
      apiJobId: "123e4567-e89b-42d3-a456-426614174000",
      apiOwnerVersion: 1,
      parentOperationKey: key("opk1_parentabcdefghij"),
      parentFingerprint: "a".repeat(64),
      parentDeadlineAt: Date.now() + 1000,
      childOperationKey: operationKey,
      childOperationFingerprint: opsOperationFingerprint(operation),
      requestedDeadlineAt: Date.now() + 12 * 3600_000,
      attemptId: "123e4567-e89b-42d3-a456-426614174001",
    };
    const assertion = Buffer.from(JSON.stringify(fields)).toString("base64url");
    let finish!: (x: unknown) => void;
    let execution: import("@openmapx/core/ops").ExecutionRef | undefined;
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      dispatch: async (_o, _r, c) => {
        execution = c.execution;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    try {
      const send = (id: string) =>
        app.inject({
          method: "POST",
          url: "/v1/operations",
          headers: { ...auth(apiToken), "x-openmapx-parent-execution": assertion },
          payload: {
            ...envelope(
              operation,
              id,
              operationKey,
              new Date().toISOString(),
              new Date(Date.now() + 20_000).toISOString(),
            ),
            execution: { requestedDeadlineAt: fields.requestedDeadlineAt },
          },
        });
      const first = (await send("ops1_parentFirstChild000")).json().result;
      expect(first.deadlineAt).toBe(fields.parentDeadlineAt);
      expect(execution).toMatchObject({
        deadlineAt: first.deadlineAt,
        fingerprint: first.fingerprint,
        operationFingerprint: fields.childOperationFingerprint,
      });
      await vi.advanceTimersByTimeAsync(31_001);
      const duplicate = (await send("ops1_parentDuplicate000")).json().result;
      expect(duplicate).toMatchObject({
        operationId: first.operationId,
        deadlineAt: first.deadlineAt,
        admittedAt: first.admittedAt,
        fingerprint: first.fingerprint,
        state: "termination_pending",
      });
    } finally {
      finish?.({ changed: true });
      await vi.advanceTimersByTimeAsync(0);
      await app.close();
      vi.useRealTimers();
    }
  });
  it("ends a preparation whose planning refuses it as failed without effect, not recovery_required", async () => {
    const { opsOperationFingerprint } = await import("@openmapx/core/ops");
    const requestedDeadlineAt = baseTime + 3600_000;
    const operation = {
      kind: "configurationMaintenance.prepare" as const,
      maintenanceId: "123e4567-e89b-42d3-a456-426614174010",
      candidateId: "123e4567-e89b-42d3-a456-426614174011",
      applyOperationKey: key("opk1_refusedPlanApply0"),
      applyOperationFingerprint: "c".repeat(64),
      revisionId: `cfg1_${"a".repeat(43)}`,
      expectedCurrentRevisionId: `cfg1_${"b".repeat(43)}`,
      expectedSourceRevision: "55555555-5555-4555-8555-555555555555",
      coordinatorMode: "ensure-running" as const,
      followUp: "service-apply" as const,
    };
    const operationKey = key("opk1_refusedPlanPrepare", requestedDeadlineAt);
    const assertion = Buffer.from(
      JSON.stringify({
        version: 1,
        apiJobId: "123e4567-e89b-42d3-a456-426614174012",
        apiOwnerVersion: 1,
        parentOperationKey: key("opk1_refusedPlanParent0"),
        parentFingerprint: "a".repeat(64),
        parentDeadlineAt: requestedDeadlineAt,
        childOperationKey: operationKey,
        childOperationFingerprint: opsOperationFingerprint(operation),
        requestedDeadlineAt,
        attemptId: "123e4567-e89b-42d3-a456-426614174013",
      }),
    ).toString("base64url");
    const snapshots: import("./journal").PersistedOpsJob[][] = [];
    const dispatch = vi.fn();
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      journal: {
        records: () => [],
        foreignRecords: () => [],
        replace: async (records) => {
          snapshots.push(structuredClone([...records]));
        },
      },
      dispatch,
    });
    try {
      // This runtime has no candidate source, so planning refuses before any lease.
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: { ...auth(apiToken), "x-openmapx-parent-execution": assertion },
        payload: {
          ...envelope(operation, "ops1_refusedPlanFirst000", operationKey),
          execution: { requestedDeadlineAt },
        },
      });
      expect(response.statusCode, response.body).toBe(202);
      const status = (
        await app.inject({
          method: "GET",
          url: `/v1/operations/${response.json().result.operationId}`,
          headers: auth(apiToken),
        })
      ).json().result;
      expect(status).toMatchObject({ state: "failed", errorClass: "runtime" });
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject([{ state: "failed", errorClass: "runtime" }]);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
  it("retains a redacted live tail and independent failure evidence through the journal", async () => {
    const { OpsExecutionFailure } = await import("./runtime");
    let fail!: (x: unknown) => void;
    const snapshots: import("./journal").PersistedOpsJob[][] = [];
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      now: () => new Date(nowIso),
      journal: {
        records: () => [],
        foreignRecords: () => [],
        replace: async (records) => {
          snapshots.push(structuredClone([...records]));
        },
      },
      dispatch: async (_o, _r, c) => {
        c.emitLog("stderr", "password=hidden");
        for (let i = 0; i < 100; i++) c.emitLog("stdout", "x".repeat(4096));
        c.emitLog("stderr", "last-diagnostic");
        return new Promise((_resolve, reject) => {
          fail = reject;
        });
      },
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: envelope({ kind: "service.build", serviceId: "valhalla" }),
      });
      const id = response.json().result.operationId;
      const live = (
        await app.inject({ method: "GET", url: `/v1/operations/${id}`, headers: auth(apiToken) })
      ).json().result;
      expect(live.diagnostics.truncated).toBe(true);
      expect(live.diagnostics.tail[0].message).toBe("[output truncated]");
      expect(JSON.stringify(live)).not.toContain("hidden");
      fail(
        new OpsExecutionFailure("runtime", {
          diagnostics: {
            tail: [{ stream: "stderr", message: "password=private" }],
            truncated: false,
          },
        }),
      );
      await vi.waitFor(() => expect(snapshots.at(-1)?.[0]?.state).toBe("failed"));
      const retained = snapshots.at(-1)?.[0];
      expect(retained?.failureResult?.diagnostics?.tail[0]?.message).toBe("password=[redacted]");
      expect(retained?.result).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

it("observer abort leaves the admitted backend running until its real completion", async () => {
  const { waitForOpsResult, OpsObservationPending } = await import(
    "../../api/src/services/ops-client"
  );
  const { parseOpsJobStatusForKind } = await import("@openmapx/core/ops");
  const observer = new AbortController();
  let backendSignal: AbortSignal | undefined;
  let finish!: (x: unknown) => void;
  const app = await buildOpsAgentServer({
    tokens: { api: apiToken, "data-manager": dataManagerToken },
    resourcePolicy: allowAll,
    now: () => new Date(nowIso),
    dispatch: async (_o, _r, c) => {
      backendSignal = c.signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/operations",
      headers: auth(apiToken),
      payload: envelope({ kind: "service.build", serviceId: "valhalla" }),
    });
    const admission = response.json().result;
    const status = async () =>
      parseOpsJobStatusForKind(
        "service.build",
        (
          await app.inject({
            method: "GET",
            url: `/v1/operations/${admission.operationId}`,
            headers: auth(apiToken),
          })
        ).json().result,
      );
    const cancel = vi.fn();
    await expect(
      waitForOpsResult(
        { status, cancel } as unknown as import("../../api/src/services/ops-client").ApiOpsClient,
        "service.build",
        admission,
        {
          signal: observer.signal,
          sleep: async () => {
            observer.abort();
          },
        },
      ),
    ).rejects.toBeInstanceOf(OpsObservationPending);
    expect(backendSignal?.aborted).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    finish({ completed: true });
    await vi.waitFor(async () => expect((await status()).state).toBe("succeeded"));
  } finally {
    finish?.({ completed: true });
    await app.close();
  }
});

it.each([0, 1])(
  "fix4 retains safe credential continuations, truncation and final diagnostics through the real CLI/server boundary (exit %s)",
  async (exitCode) => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createDefaultFixedCli, createAdministrativeRuntime } = await import(
      "./administrative-runtime"
    );
    const { createUnavailableRuntime } = await import("./runtime");
    const root = mkdtempSync(join(tmpdir(), "openmapx-fix1-diagnostics-"));
    const suffix = " https://synthetic-user:443";
    const frames = [
      'password="closed" token="synthetic-first\n',
      'synthetic-continuation\\"still-open\n',
      'synthetic-final"\n',
      'pass\x1b[31mword="ansi-first\n',
      'ansi-continuation"\n',
      ...["accesstoken", "accessToken", "ACCESSTOKEN"].flatMap((key, index) => {
        const ending = ["\n", "\r\n", "\r"][index];
        return [
          `${key}="synthetic-access-first-${index}${ending}`,
          `synthetic-access-second-${index}"${ending}`,
        ];
      }),
      ...["Bearer", "Basic", "Token"].flatMap((scheme, index) => {
        const ending = ["\n", "\r\n", "\r"][index];
        return [`Authorization: ${scheme}${ending}`, `synthetic-auth-value-${index}${ending}`];
      }),
      "Authorization: Bea\r",
      "rer synthetic-review-r3-continuation\n",
      "Authorization: To\r\n",
      "ken synthetic-review-r3-crlf-continuation\n",
      "Authorization: B\r",
      "ea\r",
      "rer synthetic-review-r4-continuation\n",
      "Authorization: B\r\n",
      "a\r\n",
      "sic synthetic-review-r4-basic\r\n",
      "Authorization: T\r",
      "o\r\n",
      "ken\r",
      "synthetic-review-r4-token\r",
      `${"x".repeat(4096 - Buffer.byteLength(suffix))}${suffix}@host.invalid/path\n`,
      `${"x".repeat(6000)}\n`,
      "last-diagnostic\n",
    ];
    writeFileSync(
      join(root, "cli.mjs"),
      `for(const frame of ${JSON.stringify(frames)})for(const byte of Buffer.from(frame))process.stdout.write(Buffer.from([byte]));process.exitCode=${exitCode};`,
      { mode: 0o644 },
    );
    const runtime = createUnavailableRuntime();
    createAdministrativeRuntime(runtime, {
      rootDir: root,
      runFixedCli: createDefaultFixedCli(root, join(root, "agent.mjs")),
      loadBuildAuthority: async () => [
        {
          serviceId: "osrm",
          enabled: true,
          isBuiltIn: true,
          buildCommand: "openmapx services build osrm",
        },
      ],
    });
    const retained: import("./journal").PersistedOpsJob[][] = [];
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      runtime,
      journal: {
        records: () => [],
        foreignRecords: () => [],
        replace: async (x) => {
          retained.push(structuredClone([...x]));
        },
      },
    });
    try {
      const payload = {
        ...envelope({ kind: "service.build", serviceId: "osrm" }),
        version: 1,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 20000).toISOString(),
      };
      const response = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload,
      });
      const id = response.json().result.operationId;
      await vi.waitFor(
        () => expect(retained.at(-1)?.[0]?.state).toBe(exitCode === 0 ? "succeeded" : "failed"),
        { timeout: 3000 },
      );
      const status = (
        await app.inject({
          method: "GET",
          url: `/v1/operations/${id}`,
          headers: { ...auth(apiToken), "x-ops-protocol-version": "1" },
        })
      ).json().result;
      expect(status.diagnostics.truncated).toBe(true);
      expect(status.diagnostics.tail).toContainEqual({
        stream: "stdout",
        message: "last-diagnostic",
      });
      expect(retained.at(-1)?.[0]?.diagnostics?.truncated).toBe(true);
      const events = (
        await app.inject({
          method: "GET",
          url: `/v1/operations/${id}/events`,
          headers: auth(apiToken),
        })
      ).json();
      const all = JSON.stringify({ status, events, retained });
      for (const secret of [
        "synthetic-first",
        "synthetic-continuation",
        "synthetic-final",
        "ansi-first",
        "ansi-continuation",
        "synthetic-user",
        "synthetic-access-first-",
        "synthetic-access-second-",
        "synthetic-auth-value-",
        "synthetic-review-r3-",
        "synthetic-review-r4-",
      ])
        expect(all).not.toContain(secret);
      if (exitCode !== 0)
        expect(status.failureResult.diagnostics.tail).toContainEqual({
          stream: "stdout",
          message: "last-diagnostic",
        });
    } finally {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

describe("ops protocol version", () => {
  it("refuses a status, lookup or cancellation peer that does not speak its protocol version", async () => {
    const { opsOperationFingerprint } = await import("@openmapx/core/ops");
    let finish!: (x: unknown) => void;
    const operation = {
      kind: "service.logs.follow" as const,
      serviceId: "osrm",
      tail: 10,
      maxDurationSeconds: 300,
    };
    const app = await buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": dataManagerToken },
      resourcePolicy: allowAll,
      now: () => new Date(nowIso),
      dispatch: async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    try {
      const protocol = await app.inject({
        method: "GET",
        url: "/v1/protocol",
        headers: auth(apiToken),
      });
      expect(protocol.json().result).toEqual({ versions: [1] });
      // This agent forms its answer and its offer in exactly the declared shape.
      expect(OPS_ENVELOPE_SCHEMAS.successEnvelope.safeParse(protocol.json()).success).toBe(true);
      expect(OPS_ENVELOPE_SCHEMAS.protocolOffer.safeParse(protocol.json().result).success).toBe(
        true,
      );
      const admission = (
        await app.inject({
          method: "POST",
          url: "/v1/operations",
          headers: auth(apiToken),
          payload: envelope(operation),
        })
      ).json().result;
      expect(admission).toMatchObject({ version: 1, fingerprint: expect.any(String) });
      const requests = [
        { method: "GET" as const, url: `/v1/operations/${admission.operationId}` },
        {
          method: "GET" as const,
          url: `/v1/operation-keys/${admission.operationKey}`,
          headers: { "x-ops-body-fingerprint": opsOperationFingerprint(operation) },
        },
        {
          method: "DELETE" as const,
          url: `/v1/operations/${admission.operationId}`,
          headers: { "x-ops-operation-fingerprint": admission.fingerprint },
        },
      ];
      for (const version of [undefined, "0", "2"])
        for (const request of requests) {
          const response = await app.inject({
            method: request.method,
            url: request.url,
            headers: {
              authorization: `Bearer ${apiToken}`,
              ...request.headers,
              ...(version === undefined ? {} : { "x-ops-protocol-version": version }),
            },
          });
          expect(response.statusCode).toBe(400);
          expect(response.json().error).toEqual({
            class: "unsupported_peer",
            message: OPS_PUBLIC_ERROR_MESSAGES.unsupported_peer,
          });
        }
      for (const request of requests.slice(0, 2)) {
        const response = await app.inject({
          method: request.method,
          url: request.url,
          headers: { ...auth(apiToken), ...request.headers },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().result).toMatchObject({ version: 1, state: "running" });
      }
      const sole = await app.inject({
        method: "GET",
        url: `/v1/operation-keys/${admission.operationKey}`,
        headers: {
          ...auth(apiToken),
          "x-ops-operation-fingerprint": opsOperationFingerprint(operation),
        },
      });
      expect(sole.statusCode).toBe(400);
      const otherBody = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: { ...envelope(operation, "ops1_versionTwoBody00"), version: 2 },
      });
      expect(otherBody.statusCode).toBe(400);
      expect(otherBody.json().error.class).toBe("validation");
    } finally {
      finish?.({ lines: 0, truncated: false });
      await app.close();
    }
  });
});

it("refuses cancellation without the execution fingerprint", async () => {
  let finish!: (x: unknown) => void;
  const app = await buildOpsAgentServer({
    tokens: { api: apiToken, "data-manager": dataManagerToken },
    resourcePolicy: allowAll,
    now: () => new Date(nowIso),
    dispatch: async () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  try {
    const admission = (
      await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: auth(apiToken),
        payload: envelope({ kind: "service.build", serviceId: "osrm" }),
      })
    ).json().result;
    const rejected = await app.inject({
      method: "DELETE",
      url: `/v1/operations/${admission.operationId}`,
      headers: auth(apiToken),
    });
    expect(rejected.statusCode).toBe(409);
    const cancellation = app.inject({
      method: "DELETE",
      url: `/v1/operations/${admission.operationId}`,
      headers: { ...auth(apiToken), "x-ops-operation-fingerprint": admission.fingerprint },
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish({ completed: true });
    expect((await cancellation).statusCode).toBe(200);
  } finally {
    finish?.({ completed: true });
    await app.close();
  }
});
