import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  normalizeExecutionAdmission,
  type OpsOperation,
  opsOperationFingerprint,
} from "@openmapx/core/ops";
import { afterEach, expect, it } from "vitest";
import { createDeterministicTarGz } from "../../../packages/integration-framework/src/deterministic-tar";
import { ArtifactTransferStore } from "./artifact-transfer/store";
import type { OpsExecutionContext } from "./runtime";
import { createUnavailableRuntime, dispatchOpsOperation } from "./runtime";
import { installStandaloneIntegrationRuntime } from "./standalone-integration-runtime";

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .reverse()
    .splice(0)
    .forEach((fn) => {
      fn();
    });
});
for (const scenario of ["normal", "upload-mutated", "forged-completion"] as const) {
  it(
    `dispatches uploaded standalone installation and restart settlement under original signed receipts (scenario=${scenario})`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "openmapx-stage-consumer-"));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const infra = join(root, "infra");
      mkdirSync(join(infra, "data"), { recursive: true, mode: 0o700 });
      mkdirSync(join(root, "services"), { mode: 0o755 });
      await control.provisionControlDirectories(infra);
      const installation = control.openControlInstallation({
        infraDir: infra,
        role: "ops-agent",
        serviceIds: ["api"],
      });
      cleanup.push(() => control.closeControlInstallation(installation));
      let store = new ArtifactTransferStore({
        dataRoot: join(root, "stages"),
        privateRoot: join(root, "stage-meta"),
        capacity: () => ({ bytes: 2 * 1024 ** 3, inodes: 100000 }),
      });
      cleanup.push(() => store.close());
      const bytes = createDeterministicTarGz([
        {
          path: "manifest.json",
          contents: Buffer.from(
            JSON.stringify({
              id: "upload-fixture",
              name: "Uploaded",
              version: "1.0.0",
              platform: "1.0",
              quality: "community",
              domains: ["map-overlay"],
            }),
          ),
        },
      ]);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const stage = await store.createStage({
        purpose: "integration-artifact",
        direction: "upload",
        ownerId: "fixture-admin",
        declaredBytes: bytes.length,
        expectedSha256: sha256,
        operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
      });
      await store.upload({
        stageId: stage.stageId,
        ownerId: "fixture-admin",
        purpose: stage.purpose,
        attemptId: randomUUID(),
        deadlineAt: Date.now() + 60000,
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
      });
      const operation: OpsOperation = {
        kind: "integration.inspectInstall",
        ownerId: "fixture-admin",
        source: { kind: "uploaded-artifact", stageId: stage.stageId, expectedSha256: sha256 },
      };
      const retainedContexts = new Map<string, OpsExecutionContext>();
      const makeContext = async (operation: OpsOperation): Promise<OpsExecutionContext> => {
        const operationFingerprint = opsOperationFingerprint(operation);
        const retained = retainedContexts.get(operationFingerprint);
        if (retained) return retained;
        const admittedAt = Date.now(),
          operationKey = createControlRootOperationKey({
            notAfter: admittedAt + 600000,
            nonce: randomBytes(16),
          }),
          admission = normalizeExecutionAdmission({
            operationFingerprint,
            operationKey,
            kind: operation.kind,
            admittedAt,
            requestedDeadlineAt: admittedAt + 600000,
          });
        const execution = {
          executor: "ops-agent" as const,
          principal: "api" as const,
          executionId: `job1_${randomUUID().replaceAll("-", "")}`,
          operationKey,
          operationFingerprint,
          deadlineAt: admission.deadlineAt,
          fingerprint: admission.fingerprint,
        };
        const authority = await control.retainAdmittedControlExecution(installation, {
          execution,
          kind: operation.kind,
          operation,
          admittedAt,
          requestedDeadlineAt: admittedAt + 600000,
          serviceIds: ["api"],
        });
        const context = {
          execution,
          controlAuthority: authority,
          signal: new AbortController().signal,
          emitLog: () => {},
          claim: {
            fingerprint: operationFingerprint,
            operation,
            source: "registry",
            capability: { revisionId: "fixture", values: {} },
          },
        } satisfies OpsExecutionContext;
        retainedContexts.set(operationFingerprint, context);
        return context;
      };
      const context = await makeContext(operation);
      const runtime = createUnavailableRuntime();
      installStandaloneIntegrationRuntime(runtime, { rootDir: root, store });
      const inspection = await dispatchOpsOperation(runtime, operation, context);
      expect(inspection).toMatchObject({
        sourceKind: "uploaded-artifact",
        integrationId: "upload-fixture",
        archiveSha256: sha256,
        denials: [],
      });
      const transactionId = randomUUID();
      const installing: OpsOperation = {
        kind: "integration.install",
        inspectionId: inspection.inspectionId,
        ownerId: "fixture-admin",
        expectedContentDigest: inspection.contentDigest,
        operationId: transactionId,
      };
      await expect(
        dispatchOpsOperation(
          runtime,
          { ...installing, ownerId: "foreign" },
          await makeContext({ ...installing, ownerId: "foreign" }),
        ),
      ).rejects.toThrow(/owner/);
      if (scenario === "upload-mutated") {
        writeFileSync(join(root, "stages", stage.stageId, "content"), Buffer.from("changed"), {
          mode: 0o644,
        });
        await expect(
          dispatchOpsOperation(runtime, installing, await makeContext(installing)),
        ).rejects.toThrow(/content changed/);
        expect(existsSync(join(root, "custom_integrations", "upload-fixture"))).toBe(false);
        return;
      }
      const installContext = await makeContext(installing);
      const result = await dispatchOpsOperation(runtime, installing, installContext);
      expect(result).toMatchObject({
        outcome: "published",
        integrationId: "upload-fixture",
        contentDigest: inspection.contentDigest,
      });
      await expect(
        store.deleteStage({ stageId: stage.stageId, ownerId: "fixture-admin" }),
      ).rejects.toMatchObject({ statusCode: 409 });
      if (scenario === "forged-completion") {
        const staging = join(root, "custom_integrations/.staging");
        const workspace = readdirSync(staging).find(
          (name) =>
            name.startsWith("preparation-") && existsSync(join(staging, name, "publication.json")),
        );
        if (!workspace) throw Error("Missing actual shared publication journal");
        const path = join(staging, workspace, "publication.json"),
          record = JSON.parse(readFileSync(path, "utf8"));
        writeFileSync(path, JSON.stringify({ ...record, outcome: "committed" }), { mode: 0o644 });
        rmSync(join(root, "custom_integrations", "upload-fixture"), { recursive: true });
        await expect(dispatchOpsOperation(runtime, installing, installContext)).rejects.toThrow(
          /ENOENT|publication|changed|Published/i,
        );
        const settle: OpsOperation = {
          kind: "integration.settle",
          transactionId,
          decision: "commit",
          expectedContentDigest: inspection.contentDigest,
        };
        await expect(
          dispatchOpsOperation(runtime, settle, await makeContext(settle)),
        ).rejects.toThrow(/journal|publication|changed|auth/i);
        expect(
          (
            await store.getStage({
              stageId: stage.stageId,
              ownerId: "fixture-admin",
              purpose: stage.purpose,
            })
          ).state,
        ).toBe("claimed");
        return;
      }
      store.close();
      store = new ArtifactTransferStore({
        dataRoot: join(root, "stages"),
        privateRoot: join(root, "stage-meta"),
        capacity: () => ({ bytes: 2 * 1024 ** 3, inodes: 100000 }),
      });
      expect(
        (
          await store.getStage({
            stageId: stage.stageId,
            ownerId: "fixture-admin",
            purpose: stage.purpose,
          })
        ).state,
      ).toBe("claimed");
      await expect(
        store.deleteStage({ stageId: stage.stageId, ownerId: "fixture-admin" }),
      ).rejects.toMatchObject({ statusCode: 409 });
      let replacement = createUnavailableRuntime();
      installStandaloneIntegrationRuntime(replacement, { rootDir: root, store });
      const settle: OpsOperation = {
        kind: "integration.settle",
        transactionId,
        decision: "commit",
        expectedContentDigest: inspection.contentDigest,
      };
      const settleContext = await makeContext(settle);
      expect(await dispatchOpsOperation(replacement, settle, settleContext)).toMatchObject({
        outcome: "committed",
        transactionId,
      });
      expect(await dispatchOpsOperation(replacement, settle, settleContext)).toMatchObject({
        outcome: "committed",
        transactionId,
      });
      expect(
        (
          await store.getStage({
            stageId: stage.stageId,
            ownerId: "fixture-admin",
            purpose: stage.purpose,
          })
        ).state,
      ).toBe("consumed");
      await expect(
        dispatchOpsOperation(
          replacement,
          { ...settle, decision: "restore" },
          await makeContext({ ...settle, decision: "restore" }),
        ),
      ).rejects.toThrow(/different decision/);
      const inventoryOperation: OpsOperation = { kind: "integration.inventory" };
      const inventory = await dispatchOpsOperation(
        replacement,
        inventoryOperation,
        await makeContext(inventoryOperation),
      );
      expect(inventory.entries).toContainEqual(
        expect.objectContaining({
          integrationId: "upload-fixture",
          valid: true,
          contentDigest: inspection.contentDigest,
        }),
      );
      // After rollback the host cannot run this overlay, but can still remove it.
      const installed = join(root, "custom_integrations/upload-fixture");
      const manifestFile = join(installed, "manifest.json");
      mkdirSync(join(installed, "dist/web"), { recursive: true, mode: 0o755 });
      writeFileSync(join(installed, "dist/web/index.mjs"), "export default {};", { mode: 0o644 });
      writeFileSync(
        manifestFile,
        JSON.stringify({
          ...JSON.parse(readFileSync(manifestFile, "utf8")),
          webPlatform: "1.1",
          frontend: { entry: "dist/web/index.mjs", mapLayer: true },
        }),
      );
      const rollbackInventory = await dispatchOpsOperation(
        replacement,
        inventoryOperation,
        await makeContext(inventoryOperation),
      );
      const overlay = rollbackInventory.entries.find(
        (entry) => entry.integrationId === "upload-fixture",
      );
      expect(overlay).toMatchObject({ valid: true, contentDigest: expect.any(String) });
      if (!overlay?.contentDigest) throw Error("Missing overlay digest");
      for (const decision of ["restore", "commit"] as const) {
        const transactionId = randomUUID(),
          own: OpsOperation = {
            kind: "integration.inspectOwnership",
            ownerId: "fixture-admin",
            integrationId: "upload-fixture",
            operationId: transactionId,
            expectedContentDigest: overlay.contentDigest,
          };
        const checked = await dispatchOpsOperation(replacement, own, await makeContext(own));
        expect(checked).toMatchObject({ allowed: true, transactionId, version: "1.0.0" });
        const remove: OpsOperation = {
          kind: "integration.remove",
          transactionId,
          expectedContentDigest: overlay.contentDigest,
        };
        expect(
          await dispatchOpsOperation(replacement, remove, await makeContext(remove)),
        ).toMatchObject({
          outcome: "removed",
        });
        expect(existsSync(join(root, "custom_integrations/upload-fixture"))).toBe(false);
        store.close();
        store = new ArtifactTransferStore({
          dataRoot: join(root, "stages"),
          privateRoot: join(root, "stage-meta"),
          capacity: () => ({ bytes: 2 * 1024 ** 3, inodes: 100000 }),
        });
        replacement = createUnavailableRuntime();
        installStandaloneIntegrationRuntime(replacement, { rootDir: root, store });

        const settling: OpsOperation = {
            kind: "integration.settle",
            transactionId,
            decision,
            expectedContentDigest: overlay.contentDigest,
          },
          ctx = await makeContext(settling);
        expect(await dispatchOpsOperation(replacement, settling, ctx)).toMatchObject({
          outcome: decision === "commit" ? "committed" : "restored",
        });
        expect(await dispatchOpsOperation(replacement, settling, ctx)).toMatchObject({
          outcome: decision === "commit" ? "committed" : "restored",
        });
        expect(existsSync(join(root, "custom_integrations/upload-fixture"))).toBe(
          decision === "restore",
        );
      }

      {
        const directory = join(root, "custom_integrations/upload-fixture");
        mkdirSync(directory, { mode: 0o755 });
        writeFileSync(
          join(directory, "manifest.json"),
          JSON.stringify({
            id: "upload-fixture",
            name: "Uploaded",
            version: "1.0.0",
            platform: "1.0",
            quality: "community",
            domains: ["map-overlay"],
          }),
          { mode: 0o644 },
        );
        const checkedInventory = await dispatchOpsOperation(
            replacement,
            inventoryOperation,
            await makeContext(inventoryOperation),
          ),
          entry = checkedInventory.entries.find((x) => x.integrationId === "upload-fixture");
        if (!entry?.contentDigest) throw Error("Missing real inventory digest");
        const transactionId = randomUUID(),
          own: OpsOperation = {
            kind: "integration.inspectOwnership",
            integrationId: "upload-fixture",
            operationId: transactionId,
            ownerId: "fixture-admin",
            expectedContentDigest: entry.contentDigest,
          };
        expect(await dispatchOpsOperation(replacement, own, await makeContext(own))).toMatchObject({
          allowed: true,
        });
        renameSync(directory, join(root, "original-directory"));
        mkdirSync(directory, { mode: 0o755 });
        writeFileSync(join(directory, "foreign.txt"), "preserve this foreign replacement", {
          mode: 0o644,
        });
        const remove: OpsOperation = {
          kind: "integration.remove",
          transactionId,
          expectedContentDigest: entry.contentDigest,
        };
        await expect(
          dispatchOpsOperation(replacement, remove, await makeContext(remove)),
        ).rejects.toThrow(/manifest|changed/);
        expect(readFileSync(join(directory, "foreign.txt"), "utf8")).toBe(
          "preserve this foreign replacement",
        );
      }
      // Normal covers install, two ownership/removal settlement lifecycles and a
      // foreign-directory replacement with actual signed, fsynced host receipts.
    },
    scenario === "normal" ? 60_000 : 15_000,
  );
}
