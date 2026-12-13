/**
 * Neither the API's nor data-manager's credential restores a backup through
 * the operations agent. A `backup.restore` request with parameters an earlier
 * agent accepted is refused at admission as no operation at all, before any
 * job, lease, runtime call or fixed CLI, even by an agent whose runtime still
 * had a handler for it. The restore test, `backup.verify` at level `restore`,
 * and the other backup operations stay admitted. The host operator's
 * `openmapx backup restore` is the only restore.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlInstallation,
  closeControlInstallation,
  type LeaseStore,
  leaseStoreDirectory,
  openControlInstallation,
  openLeaseStore,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import { canonicalJson, type OpsRole } from "@openmapx/core/ops";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildControlTestServer, controlTestKey } from "./__fixtures__/server";
import type { OpsRuntime } from "./runtime";

const apiToken = Buffer.alloc(32, 51).toString("base64url");
const dataManagerToken = Buffer.alloc(32, 52).toString("base64url");
const TOKENS: Record<OpsRole, string> = { api: apiToken, "data-manager": dataManagerToken };
const SERVICE_IDS = ["api", "data-manager", "postgis", "redis", "web"];
const at = "2026-12-13T04:30:00.000Z";

/** Every resource a request names is permitted, so only the protocol decides. */
const permitAll = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowPreparedRun: () => true,
  allowCandidate: () => true,
  allowRegion: () => true,
  allowCountry: () => true,
  allowDataType: () => true,
  allowCatalogRevision: () => true,
  allowTrustedRevision: () => true,
};

/** Every shape the removed `backup.restore` accepted, each valid then. */
const FORMER_RESTORES = [
  ["the whole backup", { kind: "backup.restore", backupId: "weekly" }],
  [
    "selected running services",
    { kind: "backup.restore", backupId: "weekly", serviceIds: ["postgis"], stopRunning: true },
  ],
  [
    "services left stopped",
    {
      kind: "backup.restore",
      backupId: "weekly",
      serviceIds: ["postgis", "redis"],
      stopRunning: true,
      leaveStopped: true,
    },
  ],
] as const;

interface Reply {
  statusCode: number;
  body: string;
  json(): { error?: { class?: string } };
}
interface Served {
  app: FastifyInstance;
  leaseStore: LeaseStore;
  runtime: Record<string, ReturnType<typeof vi.fn>>;
  submit(
    operation: unknown,
    name: string,
    options?: { role?: OpsRole; extra?: Record<string, unknown> },
  ): Promise<Reply>;
  jobOf(operation: unknown, name: string, role?: OpsRole): Promise<Reply>;
}
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
  vi.restoreAllMocks();
});

/** The agent's real admission, job table and leases over a control installation. */
async function serve(): Promise<Served> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-restore-authority-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await provisionControlDirectories(root);
  const installation: ControlInstallation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: SERVICE_IDS,
  });
  const leaseStore = openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" });
  const handler = (result: unknown) => vi.fn(async () => structuredClone(result));
  const runtime: Record<string, ReturnType<typeof vi.fn>> = {
    // A handler an earlier agent had; admission must never reach it.
    "backup.restore": handler({ backupId: "weekly" }),
    "backup.create": handler({ backupId: "weekly-next" }),
    "backup.delete": handler({ backupId: "weekly" }),
    "backup.verify": vi.fn(async (operation: { level: string }) =>
      operation.level === "restore"
        ? {
            integrity: { at, ok: true },
            restoreTest: { at, ok: true, durationMs: 7, skipped: null },
          }
        : { integrity: { at, ok: true } },
    ),
  };
  const app = await buildControlTestServer({
    tokens: TOKENS,
    resourcePolicy: permitAll as never,
    controlInstallation: installation,
    leaseStore,
    runtime: runtime as unknown as OpsRuntime,
  });
  cleanup.push(async () => {
    await app.close();
    closeControlInstallation(installation);
    rmSync(root, { recursive: true, force: true });
  });
  const deadlineAt = Date.now() + 3_600_000;
  const body = (operation: unknown, name: string, extra: Record<string, unknown> = {}) => ({
    version: 1,
    requestId: `ops1_${name}${crypto.randomUUID().slice(0, 8)}`,
    operationKey: controlTestKey(`opk1_${name}`, deadlineAt),
    execution: { requestedDeadlineAt: deadlineAt },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 20_000).toISOString(),
    operation,
    ...extra,
  });
  return {
    app,
    leaseStore,
    runtime,
    submit: (operation, name, options = {}) =>
      app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: {
          authorization: `Bearer ${TOKENS[options.role ?? "api"]}`,
          "x-ops-protocol-version": "1",
        },
        payload: body(operation, name, options.extra),
      }),
    // The body's digest as a caller computes it; a removed kind has no schema to normalize it.
    jobOf: (operation, name, role = "api") =>
      app.inject({
        method: "GET",
        url: `/v1/operation-keys/${controlTestKey(`opk1_${name}`, deadlineAt)}`,
        headers: {
          authorization: `Bearer ${TOKENS[role]}`,
          "x-ops-protocol-version": "1",
          "x-ops-body-fingerprint": createHash("sha256")
            .update(canonicalJson(operation))
            .digest("hex"),
        },
      }),
  };
}

/** Refused as an unknown operation: no job, no lease and no runtime call. */
async function expectNoSuchOperation(
  served: Served,
  response: Reply,
  operation: unknown,
  name: string,
  role: OpsRole = "api",
) {
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json().error?.class).toBe("validation");
  // Give a job that was admitted anyway the time to start.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(served.leaseStore.list()).toEqual([]);
  expect((await served.jobOf(operation, name, role)).statusCode).toBe(404);
  for (const spy of Object.values(served.runtime)) expect(spy).not.toHaveBeenCalled();
}

describe("a backup restore at the agent's admission", () => {
  it.each(FORMER_RESTORES)(
    "refuses the API credential's restore of %s before any job, lease or runtime call",
    async (shape, operation) => {
      const served = await serve();
      const name = `apiRestore${shape.replaceAll(" ", "")}`;
      await expectNoSuchOperation(served, await served.submit(operation, name), operation, name);
    },
  );

  it.each(FORMER_RESTORES)(
    "refuses data-manager's restore of %s, also as a lease child",
    async (shape, operation) => {
      const served = await serve();
      const name = `dmRestore${shape.replaceAll(" ", "")}`;
      await expectNoSuchOperation(
        served,
        await served.submit(operation, name, { role: "data-manager" }),
        operation,
        name,
        "data-manager",
      );
      const child = `${name}Child`;
      await expectNoSuchOperation(
        served,
        await served.submit(operation, child, {
          role: "data-manager",
          extra: {
            leaseChild: {
              leaseId: "88888888-8888-4888-8888-888888888888",
              childKey: "99999999-9999-4999-8999-999999999999",
            },
          },
        }),
        operation,
        child,
        "data-manager",
      );
    },
  );

  it("refuses a restore's fields smuggled into another backup operation", async () => {
    const served = await serve();
    for (const [name, operation] of [
      [
        "createStopRunning",
        { kind: "backup.create", backupId: "weekly", serviceIds: ["postgis"], stopRunning: true },
      ],
      [
        "verifyLeaveStopped",
        {
          kind: "backup.verify",
          backupId: "weekly",
          level: "restore",
          manifestWithoutExpirySha256: "a".repeat(64),
          leaveStopped: true,
        },
      ],
    ] as const) {
      await expectNoSuchOperation(served, await served.submit(operation, name), operation, name);
    }
  });

  it("still admits the API's restore test, integrity check, create and delete", async () => {
    const served = await serve();
    const kept = [
      [
        "keptRestoreTest",
        {
          kind: "backup.verify",
          backupId: "weekly",
          level: "restore",
          manifestWithoutExpirySha256: "a".repeat(64),
        },
      ],
      ["keptIntegrity", { kind: "backup.verify", backupId: "weekly", level: "integrity" }],
      ["keptCreate", { kind: "backup.create", backupId: "weekly-next" }],
      ["keptDelete", { kind: "backup.delete", backupId: "weekly" }],
    ] as const;
    for (const [name, operation] of kept) {
      const response = await served.submit(operation, name);
      expect(response.statusCode, response.body).toBe(202);
    }
    await vi.waitFor(() => {
      expect(served.runtime["backup.verify"]).toHaveBeenCalledTimes(2);
      expect(served.runtime["backup.create"]).toHaveBeenCalledTimes(1);
      expect(served.runtime["backup.delete"]).toHaveBeenCalledTimes(1);
    });
    expect(served.runtime["backup.verify"]).toHaveBeenCalledWith(
      expect.objectContaining({ level: "restore", manifestWithoutExpirySha256: "a".repeat(64) }),
      expect.anything(),
    );
    expect(served.runtime["backup.restore"]).not.toHaveBeenCalled();
    for (const [name, operation] of kept) {
      const refused = await served.submit(operation, `dm${name}`, { role: "data-manager" });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error?.class).toBe("authorization");
    }
  });
});
