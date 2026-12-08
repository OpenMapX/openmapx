import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The API's new image starts but never becomes healthy.
crashScenario({
  title: "an update whose API image is unhealthy",
  name: "stops before the agent, rolls back to release N and admits the next update",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const start = host.mark();
    host.unhealthyAfterRecreate("api");
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 300_000 });
    expect(job.status).toBe("failed");
    expect(job.outcome).toBe("rolled_back");
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "helper", since: start })
      .map((call) => call.args.at(-1));
    // The agent is recreated last; it is not replaced after a failed service.
    expect(recreated).not.toContain("ops-agent");
    // The database is unchanged, so the API is recreated from release N again.
    expect(recreated.filter((service) => service === "api")).toHaveLength(2);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    // A rolled-back update is closed: the next one is admitted.
    expect((await host.submitUpdate()).status).toBe(200);
  },
});
