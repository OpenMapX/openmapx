import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Release N+1 migrates the database, and its migration fails before it commits.
crashScenario({
  title: "an update whose database migration fails",
  name: "ends contained with release N's API running again in its own container and no service recreated",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  host: { migrates: true },
  run: async (host) => {
    const start = host.mark();
    const api = host.serviceContainer("api");
    const headBefore = await host.migrationHead();
    host.failMigration();
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 600_000 });
    expect(job.outcome).toBe("contained");
    // The migration stopped the API; the restore started that same container again.
    expect(host.serviceContainer("api")).toMatchObject({ id: api?.id, status: "running" });
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    const update = host.update();
    expect(update?.outcome).toBe("contained");
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(await host.migrationHead()).toBe(headBefore);
    expect(host.dockerEffects({ command: "compose up", since: start })).toEqual([]);
  },
});
