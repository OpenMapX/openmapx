import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Release N+1 migrates the database, and its API image is unhealthy after the
// migration; the operator stops the API and reverts from the host.
crashScenario({
  title:
    "an update whose API is unhealthy after the migration, reverted from the host with the API down",
  name: "ends partial, and update revert returns to release N's generation, API and database head and releases every lease",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    host.unhealthyAfterMigration("api");
    const submitted = await host.submitUpdate({ backup: true });
    expect(submitted.status).toBe(200);
    // A partial update is held for the operator: its job may stay unfinished.
    const job = await host.waitForJob(submitted.jobId as string, {
      timeoutMs: 600_000,
      until: (view) => view.terminal || view.outcome === "partial",
    });
    expect(job.outcome).toBe("partial");
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "partial" });
    // The maintenance settled: the host's revert has nothing to wait for.
    const attemptLeases = new Set(update?.attempts.map((attempt) => attempt.leaseId));
    await host.waitUntil(
      async () => !host.heldLeases().some((lease) => attemptLeases.has(lease.leaseId)),
      300_000,
      "the maintenance root to be released",
    );
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("next"));

    // Fail the first publication after the pointer rename, then resume on the same target.
    const unblock = host.blockSelectionWrite();
    const interrupted = await host.runHostCli(["update", "revert", "--yes"], { apiDown: true });
    expect(interrupted.code).not.toBe(0);
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.update()).toMatchObject({ open: true, outcome: "unknown" });
    unblock();
    const revert = await host.runHostCli(["update", "revert", "--yes"]);
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain("ended reverted");
    expect(host.selectionMatchesCurrent()).toBe(true);
    const reverted = host.update();
    expect(reverted).toMatchObject({ open: false, outcome: "reverted" });
    expect(reverted?.attempts.at(-1)).toMatchObject({ mode: "revert", launchedBy: "host-cli" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.serviceContainer("api")).toMatchObject({ status: "running", health: "healthy" });
    await host.waitUntil(() => host.answers("api"), 180_000, "release N's API to answer");
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("current"));
    expect(host.heldLeases()).toEqual([]);
  },
});
