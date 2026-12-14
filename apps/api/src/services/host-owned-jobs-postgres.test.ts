import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

const LIFECYCLE_TYPES = [
  "extension.install",
  "extension.enable",
  "extension.disable",
  "extension.remove",
  "extension.purge",
] as const;

dbDescribe("Admin cancellation of host-owned extension jobs on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;

  const insertJob = async (type: string, status: string, payload: unknown = {}) => {
    // Host decisions and local safety disables are queued with no creator.
    const [row] = await fixture.sql<{ id: string }[]>`
      INSERT INTO admin_job (type, status, payload, result, protocol, created_by_user_id)
      VALUES (${type}, ${status}, ${JSON.stringify(payload)}::jsonb, '{}'::jsonb,
        ${JSON.stringify({ execution: { owner: crypto.randomUUID(), version: 1 } })}::jsonb, NULL)
      RETURNING id`;
    if (!row) throw new Error("no job");
    return row.id;
  };
  const read = async (id: string) => {
    const [row] = await fixture.sql<
      { status: string; finished_at: Date | null; protocol: Record<string, unknown> }[]
    >`SELECT status, finished_at, protocol FROM admin_job WHERE id = ${id}`;
    if (!row) throw new Error("no job");
    return row;
  };

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
  }, 90_000);

  afterAll(async () => {
    vi.doUnmock("../db");
    await fixture?.stop();
  });

  beforeEach(async () => {
    await fixture.sql`DELETE FROM admin_job`;
  });

  it("refuses the durable cancellation of queued and running lifecycle jobs without a write or signal", async () => {
    const { jobRunner } = await import("./job-runner");
    const { jobEventBus } = await import("./job-events");
    const publish = vi.spyOn(jobEventBus, "publish");
    const active = (jobRunner as unknown as { active: Map<string, AbortController> }).active;
    for (const type of LIFECYCLE_TYPES)
      for (const status of ["queued", "running"] as const) {
        // Request-shaped payload data never decides ownership.
        const id = await insertJob(type, status, {
          id: "demo",
          actorId: null,
          initiator: "admin",
          ...(type === "extension.disable" ? { reason: "incompatible" } : {}),
        });
        const before = await read(id);
        const controller = new AbortController();
        active.set(id, controller);
        try {
          expect(await jobRunner.requestCancellation(id), `${type} ${status}`).toBe("host-owned");
          expect(await jobRunner.cancel(id), `${type} ${status}`).toBe(false);
        } finally {
          active.delete(id);
        }
        expect(controller.signal.aborted, `${type} ${status}`).toBe(false);
        expect(await read(id), `${type} ${status}`).toEqual(before);
        expect(before.protocol).not.toHaveProperty("cancelRequestedAt");
      }
    expect(publish).not.toHaveBeenCalled();

    // Unrelated jobs keep their cancellation.
    const queued = await insertJob("service.restart", "queued");
    expect(await jobRunner.requestCancellation(queued)).toBe(true);
    expect((await read(queued)).status).toBe("cancelled");
    const reload = await insertJob("integration.reload", "running");
    expect(await jobRunner.requestCancellation(reload)).toBe("running-reload");
  });

  it("never offers cancellation of a lifecycle job in the Activity list and detail", async () => {
    const activity = await import("./activity-jobs");
    const { isHostOwnedJob } = await import("./host-owned-jobs");
    const expected: Record<string, boolean> = {};
    for (const type of LIFECYCLE_TYPES)
      for (const status of ["queued", "running"]) {
        const id = await insertJob(type, status);
        expected[id] = false;
        expect(await isHostOwnedJob(id)).toBe(true);
      }
    for (const status of ["queued", "running"]) {
      const id = await insertJob("service.restart", status);
      expected[id] = true;
      expect(await isHostOwnedJob(id)).toBe(false);
    }
    // A watchdog restart is the host's receipt of its own work.
    const receipt = await insertJob("service.restart", "running", {
      service: "photon",
      initiator: "watchdog",
    });
    expected[receipt] = false;
    expect(await isHostOwnedJob(receipt)).toBe(true);
    expect(await isHostOwnedJob("0193e4a0-0000-7000-8001-00000000ffff")).toBe(false);
    const listed = await activity.listActivityJobs({ source: "application", limit: 50, offset: 0 });
    expect(Object.fromEntries(listed.jobs.map((job) => [job.id, job.cancelable]))).toEqual(
      expected,
    );
    for (const [id, cancelable] of Object.entries(expected))
      expect((await activity.getActivityJob(id, "application"))?.cancelable, id).toBe(cancelable);
  });
});
