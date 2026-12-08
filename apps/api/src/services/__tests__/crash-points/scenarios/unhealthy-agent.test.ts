import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The new operations agent, recreated last, starts but never becomes healthy.
crashScenario({
  title: "an update whose recreated agent is unhealthy",
  name: "ends rolled back with release N's agent and API, the database unchanged",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    const start = host.mark();
    const headBefore = await host.migrationHead();
    host.unhealthyAfterRecreate("ops-agent");
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    const job = await host.waitForJob(submitted.jobId as string, {
      timeoutMs: 600_000,
      until: (view) => view.terminal || view.outcome === "partial",
    });
    // The agent was attempted: the helper recreated it from release N+1.
    expect(
      host
        .dockerEffects({ command: "compose up", caller: "helper", since: start })
        .map((call) => call.args.at(-1)),
    ).toContain("ops-agent");
    // No migration ran, so the database fingerprint is unchanged and the
    // update must roll back; partial is only for a changed fingerprint.
    expect(await host.migrationHead()).toBe(headBefore);
    expect(job.outcome).toBe("rolled_back");
    const update = host.update();
    expect(update?.outcome).toBe("rolled_back");
    const agent = host.serviceContainer("ops-agent");
    expect(agent).toMatchObject({ status: "running", health: "healthy" });
    expect(agent?.imageId).toBe(host.releaseImageId("current", "ops-agent"));
    // Release N runs again.
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
  },
});
