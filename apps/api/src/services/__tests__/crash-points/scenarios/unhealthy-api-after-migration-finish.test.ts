import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Release N+1 migrates the database, and its API image is unhealthy after the
// migration; the operator fixes the cause and finishes from the host.
crashScenario({
  title: "an update whose API is unhealthy after the migration, finished from the host",
  name: "ends partial on the committed generation with release N's agent, and update finish commits it",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    const fault = host.unhealthyAfterMigration("api");
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    // A partial update is held for the operator: its job may stay unfinished.
    const job = await host.waitForJob(submitted.jobId as string, {
      timeoutMs: 600_000,
      until: (view) => view.terminal || view.outcome === "partial",
    });
    expect(job.outcome).toBe("partial");
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "partial" });
    // The maintenance settled: the host's finish has nothing to wait for.
    const attemptLeases = new Set(update?.attempts.map((attempt) => attempt.leaseId));
    await host.waitUntil(
      async () => !host.heldLeases().some((lease) => attemptLeases.has(lease.leaseId)),
      300_000,
      "the maintenance root to be released",
    );
    // The pointer stays on the generation the update committed (G1).
    expect(update?.committedRevisionId).not.toBeNull();
    expect(update?.committedRevisionId).not.toBe(update?.fromRevisionId);
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("next"));
    // The agent is recreated last, so release N's agent still runs.
    expect(host.serviceContainer("ops-agent")?.status).toBe("running");
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));

    fault.remove();
    const finish = await host.runHostCli(["update", "finish"]);
    expect(finish.code, `${finish.stdout}\n${finish.stderr}`).toBe(0);
    expect(finish.stdout).toContain("ended committed");
    const finished = host.update();
    expect(finished).toMatchObject({ open: false, outcome: "committed" });
    expect(finished?.attempts.at(-1)).toMatchObject({ mode: "finish", launchedBy: "host-cli" });
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.serviceContainer("api")?.health).toBe("healthy");
  },
});
