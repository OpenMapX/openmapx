/** Actual SQL Activity projection; admitted rows here are inert and never dispatch. */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDataExecutionControlJournal,
  openControlInstallation,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import { createControlRootOperationKey } from "@openmapx/core/ops";
import { expect, it, vi } from "vitest";
import { createPostgresDataExecutionStore } from "../../../../services/data-manager/src/jobs/execution/store";
import { createMigratedPostgresFixture } from "../test/postgres-fixture";

const state = vi.hoisted(() => ({
  fixture: null as Awaited<ReturnType<typeof createMigratedPostgresFixture>> | null,
}));
it.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "filters every Activity source by exact type with matching counts and watchdog identity",
  async () => {
    const fixture = await createMigratedPostgresFixture();
    state.fixture = fixture;
    try {
      await fixture.sql`INSERT INTO "user" (id, name, email, role) VALUES ('activity-admin', 'Ada', 'ada@example.test', 'admin')`;
      await fixture.sql`INSERT INTO admin_job (type, status, payload) VALUES
        ('service.restart', 'failed', '{"service":"valhalla","initiator":"watchdog"}'),
        ('service.restart', 'succeeded', '{"service":"valhalla"}'),
        ('backup.copy.run', 'succeeded', '{}')`;
      await fixture.sql`UPDATE admin_job SET created_by_user_id = 'activity-admin' WHERE type = 'service.restart' AND status = 'succeeded'`;
      await fixture.sql`INSERT INTO integration_task_run (integration_id, task_name, status, finished_at) VALUES
        ('demo', 'refresh', 'succeeded', now()), ('demo', 'other', 'failed', now())`;
      const { listActivityJobs, getActivityJob } = await import("./activity-jobs");
      const application = await listActivityJobs({
        source: "application",
        type: "service.restart",
        limit: 50,
        offset: 0,
      });
      expect(application.total).toBe(2);
      expect(application.jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: "application",
            type: "service.restart",
            initiator: "watchdog",
          }),
          expect.objectContaining({
            source: "application",
            type: "service.restart",
            initiator: null,
            actor: { id: "activity-admin", name: "Ada", email: "ada@example.test" },
          }),
        ]),
      );
      const watchdog = application.jobs.find((job) => job.initiator === "watchdog");
      if (!watchdog) throw new Error("Watchdog job missing from Activity");
      expect(await getActivityJob(watchdog.id, "application")).toMatchObject({
        initiator: "watchdog",
      });
      expect(
        await listActivityJobs({
          source: "application",
          type: "service.restart",
          filter: "failed",
          limit: 1,
          offset: 1,
        }),
      ).toEqual({ jobs: [], total: 1 });
      expect(
        await listActivityJobs({
          source: "application",
          type: "demo:refresh",
          limit: 50,
          offset: 0,
        }),
      ).toEqual({ jobs: [], total: 0 });
      const task = await listActivityJobs({
        source: "integration-task",
        type: "demo:refresh",
        limit: 50,
        offset: 0,
      });
      expect(task.total).toBe(1);
      expect(task.jobs).toEqual([
        expect.objectContaining({ source: "integration-task", type: "demo:refresh" }),
      ]);
      expect((await listActivityJobs({ type: "demo:refresh", limit: 50, offset: 0 })).total).toBe(
        1,
      );
      expect((await listActivityJobs({ source: "data-manager", limit: 50, offset: 0 })).total).toBe(
        0,
      );
    } finally {
      state.fixture = null;
      await fixture.stop();
    }
  },
  60000,
);
vi.mock("../db", () => ({
  get db() {
    if (!state.fixture) throw Error("Owned database not installed");
    return state.fixture.db;
  },
}));
it.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "offers exact durable catalog jobs for cancellation in both Activity list and detail",
  async () => {
    const fixture = await createMigratedPostgresFixture();
    state.fixture = fixture;
    const root = mkdtempSync(join(tmpdir(), "omx-activity-catalog-"));
    try {
      mkdirSync(join(root, "data"), { mode: 0o700 });
      await provisionControlDirectories(root);
      const installation = openControlInstallation({
          infraDir: root,
          role: "data-manager",
          serviceIds: ["data-manager", "motis", "motis-feed-proxy", "motis-staging"],
        }),
        store = createPostgresDataExecutionStore(fixture.sql, {
          controlJournal: createDataExecutionControlJournal(installation, fixture.sql),
        }),
        deadline = Date.now() + 60000,
        proposalId = randomUUID();
      const inputs = [
        { kind: "catalog.validate" as const, proposalId, countries: ["de"] },
        {
          kind: "catalog.activate" as const,
          proposalId,
          validationId: randomUUID(),
          expectedGenerationId: null,
          diffDigest: "d".repeat(64),
          acknowledgeLicenseChanges: true,
        },
      ];
      const { listActivityJobs, getActivityJob } = await import("./activity-jobs");
      for (const input of inputs) {
        const { record } = await store.admit(input, {
          operationKey: createControlRootOperationKey({
            notAfter: deadline,
            nonce: randomBytes(16),
          }),
          requestedDeadlineAt: deadline,
          trigger: "cron",
        });
        const listed = await listActivityJobs({ filter: "active", limit: 100, offset: 0 });
        expect(listed.jobs.find((job) => job.id === record.status.id)).toMatchObject({
          source: "data-manager",
          type: input.kind,
          cancelable: true,
        });
        expect(await getActivityJob(record.status.id, "data-manager")).toMatchObject({
          cancelable: true,
        });
        const filtered = await listActivityJobs({
          source: "data-manager",
          type: input.kind,
          limit: 100,
          offset: 0,
        });
        expect(filtered.total).toBe(1);
        expect(filtered.jobs).toEqual([
          expect.objectContaining({ id: record.status.id, type: input.kind }),
        ]);
        expect(
          (
            await listActivityJobs({
              source: "data-manager",
              type: "service.restart",
              limit: 100,
              offset: 0,
            })
          ).total,
        ).toBe(0);
        // Also while Data Manager waits for the end of what a dead worker left.
        await store.checkpoint(record.status.id, record.version, { status: "interrupted" });
        const waiting = await listActivityJobs({ filter: "active", limit: 100, offset: 0 });
        expect(waiting.jobs.find((job) => job.id === record.status.id)).toMatchObject({
          status: "interrupted",
          cancelable: true,
        });
        const message = "curl: (28) Connection timed out\nX-Api-Key: synthetic-key";
        const tail = [{ stream: "stderr", message }];
        await fixture.sql`UPDATE data_manager.job
          SET status='failed', finished_at=now(),
            execution_state=execution_state || ${JSON.stringify({ diagnostics: { tail } })}::jsonb
          WHERE id=${record.status.id}`;
        const failed = {
          status: "failed",
          error: "curl: (28) Connection timed out X-Api-Key: [redacted]",
        };
        expect(await getActivityJob(record.status.id, "data-manager")).toMatchObject(failed);
        expect((await listActivityJobs({ limit: 100, offset: 0 })).jobs).toMatchObject([failed]);
        // One catalog job runs at a time; the next one is admitted once this row is gone.
        await fixture.sql`DELETE FROM data_manager.job WHERE id=${record.status.id}`;
      }
    } finally {
      state.fixture = null;
      await fixture.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);
