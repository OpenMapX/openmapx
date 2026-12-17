import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import { createControlRootOperationKey, type OpsResourcePolicy } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { describe, expect, it, vi } from "vitest";
import {
  artifact,
  fixture,
  loads,
  record,
} from "../../../packages/cli/__tests__/fixtures/integration-store";
import { heldTargets } from "../../../packages/core/src/build-artifacts/__fixtures__/held-targets";
import { installIntegrationRuntime } from "./integration-store-runtime";
import { openOpsJobJournal } from "./journal";
import { createUnavailableRuntime } from "./runtime";
import { buildOpsAgentServer } from "./server";

const apiToken = Buffer.alloc(32, 31).toString("base64url");
const allowAllResources: OpsResourcePolicy = {
  allowGlobal: () => true,
  allowService: () => true,
  allowBackup: () => true,
  allowTrustedRevision: () => true,
};

describe("integration store runtime", () => {
  it("keeps provider redirect locators out of the ops journal and status response", async () => {
    const secretRedirect = "https://redirect.example.test/archive.tgz?token=sentinel-secret";
    const f = fixture({
      downloadError: new Error(`Too many redirects while fetching ${secretRedirect}`),
    });
    const infraDir = join(f.root, "infra/docker");
    mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
    await provisionControlDirectories(infraDir);
    const installation = openControlInstallation({
      infraDir,
      role: "ops-agent",
      serviceIds: ["ops-agent"],
    });
    const journal = await openOpsJobJournal(services.agentStatePaths(infraDir).journal);
    const now = new Date();
    const requestedDeadlineAt = now.getTime() + 60_000;
    const runtime = createUnavailableRuntime();
    installIntegrationRuntime(runtime, f.store);
    const app = buildOpsAgentServer({
      tokens: {
        api: apiToken,
        "data-manager": Buffer.alloc(32, 32).toString("base64url"),
      },
      resourcePolicy: allowAllResources,
      journal,
      controlInstallation: installation,
      now: () => now,
      randomBytes: () => Buffer.alloc(18, 33),
      runtime,
    });

    try {
      const admitted = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: { authorization: `Bearer ${apiToken}`, "x-ops-protocol-version": "1" },
        payload: {
          version: 1,
          execution: { requestedDeadlineAt },
          requestId: "ops1_redirectDiagnostic",
          operationKey: createControlRootOperationKey({
            notAfter: requestedDeadlineAt,
            nonce: Buffer.alloc(16, 34),
          }),
          issuedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 20_000).toISOString(),
          operation: {
            kind: "catalogIntegration.inspect",
            source: {
              kind: "artifact",
              url: "https://artifacts.example.test/archive.tgz",
              sha256: "a".repeat(64),
            },
          },
        },
      });
      expect(admitted.statusCode, admitted.body).toBe(202);
      const operationId = admitted.json().result.operationId as string;

      let status = await app.inject({
        method: "GET",
        url: `/v1/operations/${operationId}`,
        headers: { authorization: `Bearer ${apiToken}`, "x-ops-protocol-version": "1" },
      });
      for (
        let attempt = 0;
        attempt < 50 && status.json().result.state !== "succeeded";
        attempt += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        status = await app.inject({
          method: "GET",
          url: `/v1/operations/${operationId}`,
          headers: { authorization: `Bearer ${apiToken}`, "x-ops-protocol-version": "1" },
        });
      }

      expect(status.statusCode).toBe(200);
      expect(status.json().result).toMatchObject({
        state: "succeeded",
        result: { valid: false, problems: ["The archive could not be downloaded"] },
      });
      expect(JSON.stringify(status.json())).not.toContain("sentinel-secret");
      expect(JSON.stringify(journal.records())).not.toContain("sentinel-secret");
    } finally {
      await app.close();
      closeControlInstallation(installation);
    }
  });

  it("inspects a large integration manifest without allocating mutation authority", async () => {
    const f = fixture();
    const description = "large integration description ".repeat(3000);
    const source = await artifact(f, "weather-radar", { description });
    const infraDir = join(f.root, "infra/docker");
    mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
    await provisionControlDirectories(infraDir);
    const installation = openControlInstallation({
      infraDir,
      role: "ops-agent",
      serviceIds: ["ops-agent"],
    });
    const privateRoot = join(infraDir, "state/ops-agent/control");
    const before = readdirSync(privateRoot, { recursive: true }).sort();
    const journal = await openOpsJobJournal(services.agentStatePaths(infraDir).journal);
    const now = new Date();
    const requestedDeadlineAt = now.getTime() + 60_000;
    const runtime = createUnavailableRuntime();
    installIntegrationRuntime(runtime, f.store);
    const app = buildOpsAgentServer({
      tokens: {
        api: apiToken,
        "data-manager": Buffer.alloc(32, 32).toString("base64url"),
      },
      resourcePolicy: allowAllResources,
      journal,
      controlInstallation: installation,
      now: () => now,
      randomBytes: () => Buffer.alloc(18, 35),
      runtime,
    });
    try {
      const admitted = await app.inject({
        method: "POST",
        url: "/v1/operations",
        headers: { authorization: `Bearer ${apiToken}`, "x-ops-protocol-version": "1" },
        payload: {
          version: 1,
          execution: { requestedDeadlineAt },
          requestId: "ops1_largeInspection000",
          operationKey: createControlRootOperationKey({
            notAfter: requestedDeadlineAt,
            nonce: Buffer.alloc(16, 36),
          }),
          issuedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 20_000).toISOString(),
          operation: { kind: "catalogIntegration.inspect", source },
        },
      });
      expect(admitted.statusCode, admitted.body).toBe(202);
      const operationId = admitted.json().result.operationId as string;
      await vi.waitFor(async () => {
        const status = await app.inject({
          method: "GET",
          url: `/v1/operations/${operationId}`,
          headers: { authorization: `Bearer ${apiToken}`, "x-ops-protocol-version": "1" },
        });
        expect(status.statusCode).toBe(200);
        expect(status.json().result).toMatchObject({
          state: "succeeded",
          result: { integrationId: "weather-radar", valid: true, manifest: { description } },
        });
        expect(Buffer.byteLength(JSON.stringify(status.json().result.result))).toBeGreaterThan(
          65536,
        );
      });
      expect(readdirSync(privateRoot, { recursive: true }).sort()).toEqual(before);
      expect(heldTargets(infraDir)).toEqual([]);
      expect(record(f, "weather-radar")).toBeUndefined();
    } finally {
      await app.close();
      closeControlInstallation(installation);
    }
  });

  it("installs through the fixed CLI despite a lost publish reply and removes through the same store", async () => {
    const { installThroughLocalAgent, removeThroughLocalAgent, IntegrationInspectionRefused } =
      await import("../../../packages/cli/src/lib/agent-integrations");
    const f = fixture();
    const source = await artifact(f, "weather-radar");
    const infraDir = join(f.root, "infra/docker");
    mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o700 });
    await provisionControlDirectories(infraDir);
    const installation = openControlInstallation({
      infraDir,
      role: "ops-agent",
      serviceIds: ["ops-agent"],
    });
    const journal = await openOpsJobJournal(services.agentStatePaths(infraDir).journal);
    const runtime = createUnavailableRuntime();
    installIntegrationRuntime(runtime, f.store);
    const app = buildOpsAgentServer({
      tokens: { api: apiToken, "data-manager": Buffer.alloc(32, 32).toString("base64url") },
      resourcePolicy: allowAllResources,
      journal,
      controlInstallation: installation,
      runtime,
    });
    try {
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      const tokenFile = join(f.root, "fixed-token");
      writeFileSync(tokenFile, apiToken, { mode: 0o600 });
      vi.stubEnv("OPS_AGENT_API_TOKEN_FILE", tokenFile);
      vi.stubEnv("PORT", new URL(url).port);
      const send = globalThis.fetch;
      let lost = false;
      vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
        if (!input.startsWith(url + "/")) throw new Error("unexpected host");
        const response = await send(input, init);
        if (
          !lost &&
          response.ok &&
          init.method === "POST" &&
          JSON.parse(String(init.body)).operation.kind === "catalogIntegration.publish"
        ) {
          lost = true;
          await response.body?.cancel();
          throw new Error("operator lost the acknowledgement");
        }
        return response;
      });
      await expect(
        installThroughLocalAgent({ ...source, sha256: "0".repeat(64) }),
      ).rejects.toBeInstanceOf(IntegrationInspectionRefused);
      expect(journal.records().map((row) => row.operation.kind)).toEqual([
        "catalogIntegration.inspect",
      ]);
      expect(loads(f)).toEqual([]);
      await expect(installThroughLocalAgent(source)).resolves.toBe("weather-radar");
      expect(lost).toBe(true);
      expect(record(f, "weather-radar")).toMatchObject({ pending: null, extensionId: null });
      await f.store.recover();
      expect(loads(f)).toEqual(["weather-radar"]);
      await expect(removeThroughLocalAgent("weather-radar")).resolves.toBe(true);
      expect(loads(f)).toEqual([]);
      expect(journal.records().map((row) => row.operation.kind)).toEqual([
        "catalogIntegration.inspect",
        "catalogIntegration.inspect",
        "catalogIntegration.publish",
        "catalogIntegration.remove",
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await app.close();
      closeControlInstallation(installation);
    }
  }, 15000);
});
