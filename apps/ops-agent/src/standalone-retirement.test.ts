/**
 * The agent no longer runs a second installer for standalone integrations.
 * Neither the API's nor data-manager's credential reaches one: every retired
 * `integration.*` kind, and an `integration-artifact` upload stage, is refused
 * at admission before any job, lease or runtime call. The installer the API
 * loads from stays admitted: `catalogIntegration.*`, `installedIntegrations.inspect`
 * and ordinary artifact uploads.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeControlInstallation,
  type LeaseStore,
  leaseStoreDirectory,
  openControlInstallation,
  openLeaseStore,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import { canonicalJson, OPS_OPERATION_KINDS, type OpsRole } from "@openmapx/core/ops";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildControlTestServer, controlTestKey } from "./__fixtures__/server";
import type { OpsRuntime } from "./runtime";

const TOKENS: Record<OpsRole, string> = {
  api: Buffer.alloc(32, 51).toString("base64url"),
  "data-manager": Buffer.alloc(32, 52).toString("base64url"),
};
const SERVICE_IDS = ["api", "data-manager", "ops-agent", "web"];
const digest = "a".repeat(64);
const uuid = "81a78b3e-208b-4ba4-9ddf-870fbdf1da22";

/** Every resource a request names is permitted, so only authority decides. */
const permitAll = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowPreparedRun: () => true,
  allowCandidate: () => true,
  allowRelease: () => true,
  allowRegion: () => true,
  allowCountry: () => true,
  allowDataType: () => true,
  allowCatalogRevision: () => true,
  allowTrustedRevision: () => true,
};

/** Well-formed bodies of the retired kinds, as the API used to send them. */
const RETIRED_OPERATIONS = [
  { kind: "integration.inventory" },
  {
    kind: "integration.inspectOwnership",
    integrationId: "fixture",
    expectedContentDigest: digest,
    ownerId: "admin",
    operationId: uuid,
  },
  { kind: "integration.remove", transactionId: uuid, expectedContentDigest: digest },
  {
    kind: "integration.inspectInstall",
    ownerId: "admin",
    source: { kind: "uploaded-artifact", stageId: uuid, expectedSha256: digest },
  },
  {
    kind: "integration.install",
    ownerId: "admin",
    inspectionId: uuid,
    expectedContentDigest: digest,
    operationId: uuid,
  },
  {
    kind: "integration.settle",
    transactionId: uuid,
    decision: "commit",
    expectedContentDigest: digest,
  },
  {
    kind: "artifactTransfer.create",
    ownerId: "admin",
    purpose: "integration-artifact",
    direction: "upload",
    declaredBytes: 4,
    operationKey: "opk1_integrationArtifact01",
  },
] as const;

interface Reply {
  statusCode: number;
  json(): { error?: { class?: string } };
}
interface Served {
  app: FastifyInstance;
  leaseStore: LeaseStore;
  runtime: Record<string, ReturnType<typeof vi.fn>>;
  submit(operation: unknown, name: string, role?: OpsRole): Promise<Reply>;
  jobOf(operation: unknown, name: string, role?: OpsRole): Promise<Reply>;
}
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
  vi.restoreAllMocks();
});

/** The agent's real admission over a control installation and its lease store. */
async function serve(): Promise<Served> {
  const root = mkdtempSync(join(tmpdir(), "openmapx-standalone-retirement-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await provisionControlDirectories(root);
  const installation = openControlInstallation({
    infraDir: root,
    role: "ops-agent",
    serviceIds: SERVICE_IDS,
  });
  const leaseStore = openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" });
  const handler = (result: unknown) => vi.fn(async () => structuredClone(result));
  const stage = {
    stageId: uuid,
    purpose: "prepared-artifact",
    direction: "upload",
    state: "created",
    bytes: 0,
    sha256: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cleanup: "pending",
  };
  // A handler for every retired kind as well, so only admission decides.
  const runtime: Record<string, ReturnType<typeof vi.fn>> = {
    ...Object.fromEntries(RETIRED_OPERATIONS.map(({ kind }) => [kind, handler({})])),
    "artifactTransfer.create": handler(stage),
    "installedIntegrations.inspect": handler({ integrations: [], unrecorded: [] }),
    "catalogIntegration.inspect": handler({
      integrationId: null,
      valid: false,
      problems: [],
      manifest: null,
    }),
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
  const headers = (role: OpsRole) => ({
    authorization: `Bearer ${TOKENS[role]}`,
    "x-ops-protocol-version": "1",
  });
  return {
    app,
    leaseStore,
    runtime,
    submit: (operation, name, role = "api") =>
      app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: headers(role),
        payload: {
          version: 1,
          requestId: `ops1_${name}${crypto.randomUUID().slice(0, 8)}`,
          operationKey: controlTestKey(`opk1_${name}`, deadlineAt),
          execution: { requestedDeadlineAt: deadlineAt },
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 20_000).toISOString(),
          operation,
        },
      }),
    jobOf: (operation, name, role = "api") =>
      app.inject({
        method: "GET",
        url: `/v1/operation-keys/${controlTestKey(`opk1_${name}`, deadlineAt)}`,
        headers: {
          ...headers(role),
          "x-ops-body-fingerprint": createHash("sha256")
            .update(canonicalJson(operation))
            .digest("hex"),
        },
      }),
  };
}

async function expectRefusedBeforeAdmission(
  served: Served,
  operation: unknown,
  name: string,
  role: OpsRole,
) {
  const response = await served.submit(operation, name, role);
  expect([400, 403]).toContain(response.statusCode);
  expect(["authorization", "validation"]).toContain(response.json().error?.class);
  // Give a job that was admitted anyway the time to start.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(served.leaseStore.list()).toEqual([]);
  expect((await served.jobOf(operation, name, role)).statusCode).toBe(404);
  for (const spy of Object.values(served.runtime)) expect(spy).not.toHaveBeenCalled();
}

const cases = RETIRED_OPERATIONS.map((operation) => {
  const label =
    operation.kind === "artifactTransfer.create"
      ? `${operation.kind} (${operation.purpose})`
      : operation.kind;
  return [label, operation] as const;
});

describe("the retired standalone integration installer at the agent's admission", () => {
  it("is no longer an operation kind", () => {
    expect(OPS_OPERATION_KINDS.filter((kind) => kind.startsWith("integration."))).toEqual([]);
  });

  it.each(cases)(
    "refuses the API credential's %s before any job, lease or runtime call",
    async (label, operation) => {
      const served = await serve();
      await expectRefusedBeforeAdmission(
        served,
        operation,
        `api${label.replace(/\W/g, "")}`,
        "api",
      );
    },
  );

  it.each(cases)("refuses data-manager's %s", async (label, operation) => {
    const served = await serve();
    await expectRefusedBeforeAdmission(
      served,
      operation,
      `dm${label.replace(/\W/g, "")}`,
      "data-manager",
    );
  });

  it("still admits the API's catalog integration inspection, installed inventory and ordinary uploads", async () => {
    const served = await serve();
    const inventory = await served.submit({ kind: "installedIntegrations.inspect" }, "inventory");
    expect(inventory.statusCode).toBe(200);
    expect(served.runtime["installedIntegrations.inspect"]).toHaveBeenCalledTimes(1);
    const upload = await served.submit(
      {
        kind: "artifactTransfer.create",
        ownerId: "admin",
        purpose: "prepared-artifact",
        direction: "upload",
        declaredBytes: 4,
        operationKey: "opk1_preparedArtifact0001",
      },
      "preparedUpload",
    );
    expect(upload.statusCode).toBe(200);
    expect(served.runtime["artifactTransfer.create"]).toHaveBeenCalledTimes(1);
    const inspect = await served.submit(
      {
        kind: "catalogIntegration.inspect",
        source: { kind: "artifact", url: "https://example.test/integration.tgz", sha256: digest },
      },
      "catalogInspect",
    );
    expect(inspect.statusCode).toBe(202);
    await vi.waitFor(() =>
      expect(served.runtime["catalogIntegration.inspect"]).toHaveBeenCalledTimes(1),
    );
    const refused = await served.submit(
      { kind: "installedIntegrations.inspect" },
      "dmInventory",
      "data-manager",
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error?.class).toBe("authorization");
  });
});
