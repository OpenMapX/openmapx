import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
} from "@openmapx/core/ops";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { createConfigurationPostgresFixture } from "../../../../../apps/api/src/test/configuration-postgres-fixture";

import { registerApi } from "../../../../../services/data-manager/src/api.js";
import { registerAuth } from "../../../../../services/data-manager/src/auth.js";
import { setupCron } from "../../../../../services/data-manager/src/cron.js";
import { installDataMutationAdmission } from "../../../../../services/data-manager/src/jobs/execution/admission.js";
import { createDataConfigurationMaintenance } from "../../../../../services/data-manager/src/jobs/execution/configuration-maintenance.js";
import { createDataExecutionDispatcher } from "../../../../../services/data-manager/src/jobs/execution/dispatch.js";
import { installLocalDataExecutions } from "../../../../../services/data-manager/src/jobs/execution/local.js";
import { createDataExecutionReceiver } from "../../../../../services/data-manager/src/jobs/execution/receiver.js";
import { createDataExecutionRuntime } from "../../../../../services/data-manager/src/jobs/execution/runtime.js";
import { createPostgresDataExecutionStore } from "../../../../../services/data-manager/src/jobs/execution/store.js";
import { resolveOperationsProfile } from "../../../../../services/data-manager/src/jobs/transitous/operations-profile.js";
import { createSingleFlightController } from "../../../../../services/data-manager/src/jobs/transitous/single-flight.js";
import { PostgresOfflinePackageAccountingStore } from "../../../../../services/data-manager/src/offline-packages/postgres-accounting.js";
import type { OfflinePackageJobRecord } from "../../../../../services/data-manager/src/offline-packages/types.js";
import { StateStore } from "../../../../../services/data-manager/src/state.js";

describe.skipIf(
  !process.env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL &&
    process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1",
)("configuration fence real PostgreSQL and retained grants", () => {
  it("replays preparation and refusal, excludes racing admissions and expires only old receipts", async () => {
    const { sql, stop } = await createConfigurationPostgresFixture();
    const root = mkdtempSync(join(tmpdir(), "openmapx-release-fence-"));
    mkdirSync(join(root, "data"));
    mkdirSync(control.controlPrivateRoot(root, "data-manager"), { recursive: true, mode: 0o700 });
    const dm = control.openControlInstallation({
      infraDir: root,
      role: "data-manager",
      serviceIds: ["data-manager"],
    });

    const ids: string[] = [];
    try {
      const fence = createDataConfigurationMaintenance(sql, dm);
      await fence.startup();
      function request() {
        const deadlineAt = Date.now() + 60000;
        const operationKey = createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: randomBytes(16),
        });
        const ownerPrepare: ExecutionRef = {
          executor: "ops-agent",
          principal: "api",
          executionId: `job1_${randomUUID()}`,
          operationKey,
          operationFingerprint: "a".repeat(64),
          fingerprint: "b".repeat(64),
          deadlineAt,
        };
        const input = {
          maintenanceId: randomUUID(),
          candidateId: randomUUID(),
          ownerPrepare,
          planDigest: "1".repeat(64),
          hardlinkPlanDigest: null,
          revisionId: `cfg1_${"r".repeat(43)}`,
          serviceIds: ["data-manager"],
          coordinatorMode: "require-running" as const,
        };
        const kind = "configuration-maintenance.prepare";
        const operationFingerprint = control.controlDigest({ kind, ...input });
        const delegation: control.ControlDelegation = {
          kind,
          phase: "configuration-fence",
          leaseId: randomUUID(),
          childKey: randomUUID(),
          owner: ownerPrepare,
          parent: ownerPrepare,
          targets: input.serviceIds,
          origin: { issuer: "ops-agent", version: 1, rootKey: operationKey, notAfter: deadlineAt },
          execution: {
            executor: "data-manager",
            principal: "api",
            executionId: randomUUID(),
            operationKey: `opk1_${randomUUID()}`,
            operationFingerprint,
            deadlineAt,
            fingerprint: executionFingerprint({
              kind,
              operationFingerprint,
              deadlineAt,
              parent: control.retainedControlParent(ownerPrepare),
            }),
          },
        };
        ids.push(input.maintenanceId);
        return { ...input, delegation };
      }
      const refused = request(),
        fresh = request();
      await fence.withAdmission(async () => {
        await expect(fence.prepare(refused, "ops-agent")).rejects.toThrow(
          "configuration_maintenance_busy",
        );
      });
      await expect(fence.prepare(refused, "ops-agent")).rejects.toThrow(
        "configuration_maintenance_busy",
      );
      const old = request();
      await fence.withAdmission(async () => {
        await expect(fence.prepare(old, "ops-agent")).rejects.toThrow(
          "configuration_maintenance_busy",
        );
      });
      await sql`UPDATE data_manager.configuration_fence SET settled_at=now()-interval '96 hours' WHERE maintenance_id=${old.maintenanceId}`;
      const receipt = await fence.prepare(fresh, "ops-agent");
      expect(receipt).toMatchObject({
        state: "prepared",
        fenceId: fresh.delegation.execution.executionId,
      });
      expect(await fence.prepare(fresh, "ops-agent")).toEqual(receipt);
      await expect(fence.withAdmission(async () => true)).rejects.toThrow(
        "configuration_maintenance_busy",
      );
      expect(
        await sql`SELECT maintenance_id FROM data_manager.configuration_fence WHERE status='refused'`,
      ).toEqual([{ maintenance_id: refused.maintenanceId }]);
    } finally {
      for (const id of ids)
        await sql`DELETE FROM data_manager.configuration_fence WHERE maintenance_id=${id}`;
      await stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
  it("keeps a host update fenced across restarts and allows only that release's links", async () => {
    const { sql, stop } = await createConfigurationPostgresFixture();
    const root = mkdtempSync(join(tmpdir(), "openmapx-release-fence-"));
    mkdirSync(join(root, "data"));
    mkdirSync(control.controlPrivateRoot(root, "data-manager"), { recursive: true, mode: 0o700 });
    const dm = control.openControlInstallation({
      infraDir: root,
      role: "data-manager",
      serviceIds: ["data-manager"],
    });
    const updateId = randomUUID();
    try {
      const targets = ["data-manager", "postgis"];
      const deadlineAt = Date.now() + 60000;
      const ownerFor = (kind: string, releaseUpdateId: string): ExecutionRef => {
        const operationFingerprint = control.controlDigest({ kind, targets, releaseUpdateId });
        return {
          executor: "host-cli",
          principal: "host-cli",
          executionId: randomUUID(),
          operationKey: createControlRootOperationKey({
            notAfter: deadlineAt,
            nonce: randomBytes(16),
          }),
          operationFingerprint,
          deadlineAt,
          fingerprint: executionFingerprint({ kind, operationFingerprint, deadlineAt }),
        };
      };
      const ownerPrepare = ownerFor("release.apply", updateId);
      const input = {
        maintenanceId: updateId,
        candidateId: updateId,
        ownerPrepare,
        planDigest: "1".repeat(64),
        hardlinkPlanDigest: null,
        revisionId: `cfg1_${"r".repeat(43)}`,
        serviceIds: ["data-manager"],
        coordinatorMode: "require-running",
      };
      await sql`INSERT INTO data_manager.configuration_fence
        (maintenance_id,candidate_id,fence_id,operation_key,plan_digest,input,status)
        VALUES (${updateId},${updateId},${ownerPrepare.executionId},${ownerPrepare.operationKey},${input.planDigest},${JSON.stringify(input)}::text::jsonb,'prepared')`;
      const fence = createDataConfigurationMaintenance(sql, dm);
      await fence.startup();
      const store = createPostgresDataExecutionStore(sql, {
        controlJournal: control.createDataExecutionControlJournal(dm, sql),
        configurationFence: fence,
      });
      for (const kind of ["traffic-live", "traffic-predicted", "data-reload"] as const) {
        const admission = {
          operationKey: createControlRootOperationKey({
            notAfter: deadlineAt,
            nonce: randomBytes(16),
          }),
          requestedDeadlineAt: deadlineAt,
          trigger: "cron" as const,
        };
        await expect(store.admit({ kind }, admission)).rejects.toThrow(
          "configuration_maintenance_busy",
        );
      }
      installDataMutationAdmission(fence);
      let dataEffects = 0;
      const singleFlight = createSingleFlightController(),
        journal = control.createDataExecutionControlJournal(dm, sql),
        ownedStore = createPostgresDataExecutionStore(sql, {
          controlJournal: journal,
          configurationFence: fence,
        }),
        runtime = createDataExecutionRuntime({
          store: ownedStore,
          dispatch: async () => {
            dataEffects++;
            throw Error("A prepared guard must reject before dispatch");
          },
        }),
        operationsPolicy = resolveOperationsProfile({ countries: ["de"] }),
        dispatcher = createDataExecutionDispatcher({
          dataDir: join(root, "data"),
          state: new StateStore(join(root, "data")),
          sql,
          singleFlight,
          operationsPolicy,
        }),
        receiver = createDataExecutionReceiver({
          runtime,
          installation: dm,
          configurationFence: fence,
          dispatcher,
          operationsPolicy,
        }),
        app = Fastify();
      installLocalDataExecutions(receiver);
      registerAuth(app, {
        api: "guard-fixture-token-api",
        "ops-agent": "guard-fixture-token",
        "host-cli": "guard-fixture-token-cli",
      });
      registerApi(app, {
        executionReceiver: receiver,
        dataDir: join(root, "data"),
        operationsPolicy,
        searchIndexSql: sql,
        bakePredicted: async () => {
          dataEffects++;
          throw Error("Guard must precede bake");
        },
      });
      const beforeRows =
          await sql`SELECT id,metadata,status,finished_at FROM data_manager.job ORDER BY id`,
        beforeFences = await sql`SELECT * FROM data_manager.configuration_fence`;
      try {
        // Each mutation comes from a caller whose own token may use its route.
        for (const [url, payload, token] of [
          ["/ambient-places/enabled", { enabled: false }, "guard-fixture-token-api"],
          ["/ambient-places/rollback", {}, "guard-fixture-token-api"],
          ["/transit/sync", { countries: ["de"] }, "guard-fixture-token-api"],
          ["/transit/restart-motis", {}, "guard-fixture-token-api"],
          ["/traffic/predicted/bake", {}, "guard-fixture-token-cli"],
          ["/datasets/reload", {}, "guard-fixture-token-cli"],
        ] as const) {
          const response = await app.inject({
            method: "POST",
            url,
            payload,
            headers: { authorization: `Bearer ${token}` },
          });
          expect(response.statusCode, url + response.body).toBe(409);
        }
        // In-process work of both classes is refused at admission.
        for (const input of [{ kind: "traffic-predicted" }, { kind: "data-reload" }] as const)
          await expect(
            receiver.runLocal(
              input,
              async () => {
                dataEffects++;
              },
              { trigger: "cron" },
            ),
          ).rejects.toThrow("configuration_maintenance_busy");
        const offline = new PostgresOfflinePackageAccountingStore(sql),
          candidate: OfflinePackageJobRecord = {
            jobId: randomUUID(),
            request: {
              request: {
                bbox: { west: 1, south: 1, east: 2, north: 2 },
                minZoom: 1,
                maxZoom: 2,
                provider: "openmapx",
              },
              effective: { bbox: { west: 1, south: 1, east: 2, north: 2 }, minZoom: 1, maxZoom: 2 },
              source: {
                datasetId: "openmapx",
                datasetVersion: "fixture",
                sourceMaxZoom: 2,
                sourceBounds: { west: 0, south: 0, east: 3, north: 3 },
                tileSchema: "openmaptiles",
                glyphsVersion: "fixture",
                packageAlgorithmVersion: "pmtiles-area-v1",
                attribution: ["Public fixture"],
              },
              requestKey: "guard-fixture",
            },
            status: "preparing",
            packageId: `omp2-${"a".repeat(64)}`,
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          };
        await expect(
          offline.admit("a".repeat(64), candidate, {
            readManifest: async () => {
              dataEffects++;
              return undefined;
            },
          }),
        ).rejects.toThrow("configuration_maintenance_busy");
        const cron = setupCron({
          dataDir: join(root, "data"),
          countries: ["de"],
          store: new StateStore(join(root, "data")),
          singleFlight,
          executionReceiver: receiver,
          operationsPolicy,
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          syncCronExpression: "disabled",
          feedProxyReloadCronExpression: "disabled",
          stalenessCheckCronExpression: "disabled",
          trafficExtractCronExpression: "disabled",
          trafficLiveCronExpression: "disabled",
          trafficPredictedCronExpression: "disabled",
          overtureCronExpression: "disabled",
          overtureConflationRetryCronExpression: "disabled",
          runStalenessCheck: async () => {},
        });
        try {
          await cron.runSyncNow();
        } finally {
          cron.stop();
        }
        expect(dataEffects).toBe(0);
        expect(
          await sql`SELECT id,metadata,status,finished_at FROM data_manager.job ORDER BY id`,
        ).toEqual(beforeRows);
        expect(await sql`SELECT * FROM data_manager.configuration_fence`).toEqual(beforeFences);
      } finally {
        await app.close();
        await runtime.close();
      }
      const restarted = createDataConfigurationMaintenance(sql, dm);
      await restarted.startup();
      await expect(restarted.withAdmission(async () => "open")).rejects.toThrow(
        "configuration_maintenance_busy",
      );
      const links = async (ownerKind: string, releaseId: string) => {
        const owner =
          ownerKind === "release.apply" && releaseId === updateId
            ? ownerPrepare
            : ownerFor(ownerKind, releaseId);
        const dir = mkdtempSync(join(root, "link-"));
        mkdirSync(join(dir, "data"));
        mkdirSync(control.controlPrivateRoot(dir, "data-manager"), {
          recursive: true,
          mode: 0o700,
        });
        const installation = control.openControlInstallation({
          infraDir: dir,
          role: "data-manager",
        });
        try {
          const { leaseId } = await control
            .agentStoreLeases(dir, "host-cli")
            .acquire({ ownerKind, owner, targets });
          const lease = await control.inspectSenderLease(installation, leaseId, "host-cli");
          const link = {
            revisionId: `cfg1_${"n".repeat(43)}`,
            planDigest: "3".repeat(64),
            leaseId,
          };
          return await sql.begin((tx) =>
            restarted.assertLinkAdmission(tx, link, { caller: "host-cli", lease }),
          );
        } finally {
          control.closeControlInstallation(installation);
        }
      };
      for (const [kind, id] of [
        ["release.apply", randomUUID()],
        ["release.finish", randomUUID()],
        ["release.revert", updateId],
        ["system.converge", updateId],
      ] as const)
        await expect(links(kind, id)).rejects.toThrow("configuration_maintenance_busy");
      await expect(links("release.apply", updateId)).resolves.toBeUndefined();
      await expect(links("release.finish", updateId)).resolves.toBeUndefined();
      await expect(
        restarted.settle(
          {
            maintenanceId: updateId,
            candidateId: updateId,
            planDigest: input.planDigest,
            outcome: "unused",
          },
          "host-cli",
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(restarted.withAdmission(async () => "open")).rejects.toThrow(
        "configuration_maintenance_busy",
      );
    } finally {
      await sql`DELETE FROM data_manager.configuration_fence WHERE maintenance_id=${updateId}`;
      control.closeControlInstallation(dm);
      await stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
