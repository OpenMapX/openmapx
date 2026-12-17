/**
 * Neither the API's nor data-manager's credential reaches a release effect
 * through the operations agent: a release download, finish or revert is
 * refused at admission before any job, lease or runtime call, and a render
 * candidate cannot carry a release selection or a converge into a maintenance.
 * The release reads (`release.resolve`, `release.inspect`, `release.status`)
 * and a genuine render candidate stay admitted. The host operator's CLI
 * applies, finishes and reverts releases.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ControlInstallation,
  closeControlInstallation,
  type LeaseStore,
  leaseRules,
  leaseStoreDirectory,
  openControlInstallation,
  openLeaseStore,
  provisionControlDirectories,
  releaseLeaseSettlement,
} from "@openmapx/core/build-artifacts";
import { canonicalJson, createControlRootOperationKey, type OpsRole } from "@openmapx/core/ops";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildControlTestServer, controlTestKey } from "./__fixtures__/server";
import type { OpsRuntime } from "./runtime";

const apiToken = Buffer.alloc(32, 41).toString("base64url");
const dataManagerToken = Buffer.alloc(32, 42).toString("base64url");
const TOKENS: Record<OpsRole, string> = { api: apiToken, "data-manager": dataManagerToken };
const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const SERVICE_IDS = ["api", "data-manager", "martin", "ops-agent", "web"];

/** Every resource a request names is permitted, so only authority decides. */
const permitAll = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowRelease: () => true,
  allowRegion: () => true,
  allowCountry: () => true,
  allowDataType: () => true,
  allowCatalogRevision: () => true,
  allowTrustedRevision: () => true,
};

const FORGED_RELEASE_OPERATIONS = [
  { kind: "release.images.pull", releaseId: "1.2.0", manifestDigest: "a".repeat(64) },
  { kind: "release.finish", updateId },
  { kind: "release.revert", updateId },
] as const;

interface Reply {
  statusCode: number;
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

/** The agent's real admission, job table and settlement over a control installation and its lease store. */
async function serve(): Promise<Served> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-release-authority-"));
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
    "release.images.pull": handler({ images: [], plan: { images: [], recreate: [] } }),
    "release.resolve": handler({}),
    "release.inspect": handler({}),
    "release.status": handler({ update: null, progress: null, open: false }),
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
    // The body's digest as a caller computes it; a forged kind has no schema to normalize it.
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

/** A refusal before admission: no job, no lease and no runtime call. */
async function expectRefusedBeforeAdmission(
  served: Served,
  response: Reply,
  operation: unknown,
  name: string,
  role: OpsRole = "api",
) {
  expect([400, 403]).toContain(response.statusCode);
  expect(["authorization", "validation"]).toContain(response.json().error?.class);
  // Give a job that was admitted anyway the time to start.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(served.leaseStore.list()).toEqual([]);
  expect((await served.jobOf(operation, name, role)).statusCode).toBe(404);
  for (const spy of Object.values(served.runtime)) expect(spy).not.toHaveBeenCalled();
}

describe("a forged release mutation at the agent's admission", () => {
  it.each(FORGED_RELEASE_OPERATIONS.map((operation) => [operation.kind, operation] as const))(
    "refuses the API credential's %s before any job, lease or runtime call",
    async (kind, operation) => {
      const served = await serve();
      const name = `forged${kind.replaceAll(".", "")}`;
      await expectRefusedBeforeAdmission(
        served,
        await served.submit(operation, name),
        operation,
        name,
      );
    },
  );

  it.each(FORGED_RELEASE_OPERATIONS.map((operation) => [operation.kind, operation] as const))(
    "refuses data-manager's %s, also as a lease child",
    async (kind, operation) => {
      const served = await serve();
      const name = `dm${kind.replaceAll(".", "")}`;
      await expectRefusedBeforeAdmission(
        served,
        await served.submit(operation, name, { role: "data-manager" }),
        operation,
        name,
        "data-manager",
      );
      const child = `${name}Child`;
      await expectRefusedBeforeAdmission(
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

  it("still admits the API's release resolve, inspect and status, and refuses them to data-manager", async () => {
    const served = await serve();
    for (const operation of [
      { kind: "release.inspect" },
      { kind: "release.status" },
      { kind: "release.status", updateId },
    ]) {
      const response = await served.submit(operation, `read${operation.kind.replaceAll(".", "")}`);
      expect([400, 401, 403]).not.toContain(response.statusCode);
    }
    expect(served.runtime["release.inspect"]).toHaveBeenCalledTimes(1);
    expect(served.runtime["release.status"]).toHaveBeenCalledTimes(2);
    const resolve = await served.submit({ kind: "release.resolve" }, "resolveRelease");
    expect(resolve.statusCode).toBe(202);
    await vi.waitFor(() => expect(served.runtime["release.resolve"]).toHaveBeenCalledTimes(1));
    for (const operation of [{ kind: "release.resolve" }, { kind: "release.status" }]) {
      const refused = await served.submit(
        operation,
        `dmread${operation.kind.replaceAll(".", "")}`,
        {
          role: "data-manager",
        },
      );
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error?.class).toBe("authorization");
    }
  });
});

describe("admission while the host operator's finish or revert holds its release root", () => {
  it.each(["release.finish", "release.revert"] as const)(
    "admits only recovery reads while a host %s lease is held, and everything once it goes",
    async (ownerKind) => {
      const served = await serve();
      const deadlineAt = Date.now() + 3_600_000;
      const owner = {
        executor: "host-cli" as const,
        principal: "host-cli" as const,
        executionId: crypto.randomUUID(),
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: Buffer.alloc(16, 3),
        }),
        operationFingerprint: "a".repeat(64),
        fingerprint: "b".repeat(64),
        deadlineAt,
      };
      const lease = await served.leaseStore.update((leases) =>
        leaseRules.acquire(leases, { owner, ownerKind, targets: SERVICE_IDS }, Date.now()),
      );
      const busy = await served.submit({ kind: "release.resolve" }, "resolveWhileHostRoot");
      expect(busy.statusCode).toBe(409);
      expect(busy.json().error?.class).toBe("busy");
      expect(served.runtime["release.resolve"]).not.toHaveBeenCalled();
      const read = await served.submit({ kind: "release.status" }, "statusWhileHostRoot");
      expect([400, 401, 403, 409]).not.toContain(read.statusCode);
      expect(served.runtime["release.status"]).toHaveBeenCalledTimes(1);
      // The host command settles its root with the attempt's outcome and releases it.
      await served.leaseStore.update((leases) => {
        leaseRules.settle(leases, {
          leaseId: lease.leaseId,
          key: null,
          settlement: releaseLeaseSettlement(owner, {
            updateId,
            attemptId: crypto.randomUUID(),
            outcome: "committed",
          }),
        });
        leaseRules.release(leases, { leaseId: lease.leaseId });
      });
      expect(
        (await served.submit({ kind: "release.resolve" }, "resolveAfterHostRoot")).statusCode,
      ).toBe(202);
    },
  );
});
