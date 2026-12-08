import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The host restarts while the release helper replaces the API.
crashScenario({
  title: "a host restart during the replacement",
  name: "has the agent that comes up launch one resolve attempt, which continues the update and commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    const apiRecreate = host.blockDocker({
      command: "compose up",
      caller: "helper",
      service: "api",
    });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    await apiRecreate.entered;
    const restartedAt = host.mark();
    await host.restartHost();
    // The helper's Compose client went down with the host: the recreate never happens.
    apiRecreate.fail("context canceled");
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 600_000 });
    expect(job.status).toBe("succeeded");
    expect(job.outcome).toBe("committed");
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: restartedAt }),
    ).toHaveLength(1);
    const update = host.update();
    expect(update?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "resolve"]);
    expect(update?.outcome).toBe("committed");
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
  },
});
