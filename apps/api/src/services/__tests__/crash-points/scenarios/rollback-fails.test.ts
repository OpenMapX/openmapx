import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The new API image is unhealthy, and recreating the API from release N
// during the rollback fails too.
crashScenario({
  title: "an update whose rollback cannot recreate a service",
  name: "ends unknown with the update open and the maintenance root released, and update revert returns to release N",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  run: async (host) => {
    host.unhealthyAfterRecreate("api");
    // The first recreate of the API is the update's; the second the rollback's.
    const rollback = host.blockDocker(
      { command: "compose up", caller: "helper", service: "api" },
      { skip: 1, timeoutMs: 480_000 },
    );
    const submitted = await host.submitUpdate({ backup: true });
    expect(submitted.status).toBe(200);
    await rollback.entered;
    rollback.fail("Error response from daemon: injected rollback failure");
    const job = await host.waitForJob(submitted.jobId as string, {
      timeoutMs: 600_000,
      until: (view) => view.terminal || view.outcome === "unknown",
    });
    expect(job.outcome).toBe("unknown");
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "unknown" });
    const attemptLeases = new Set(update?.attempts.map((attempt) => attempt.leaseId));
    // The maintenance settled: the root its attempts ran under is released.
    await host.waitUntil(
      async () => !host.heldLeases().some((lease) => attemptLeases.has(lease.leaseId)),
      300_000,
      "the maintenance root to be released",
    );

    const revert = await host.runHostCli(["update", "revert", "--yes"]);
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain("ended reverted");
    expect(host.update()).toMatchObject({ open: false, outcome: "reverted" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
  },
});
