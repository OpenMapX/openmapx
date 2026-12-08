import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The release helper dies between recreating data-manager and the API.
crashScenario({
  title: "an update whose helper is killed mid-recreate",
  name: "is continued by one resolve attempt that replaces no service twice and commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const start = host.mark();
    const apiRecreate = host.blockDocker({
      command: "compose up",
      caller: "helper",
      service: "api",
    });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    await apiRecreate.entered;
    expect(await host.killHelpers()).toBe(1);
    const killedAt = host.mark();
    // The helper's Compose client died with it: the recreate never happens.
    apiRecreate.fail("context canceled");
    // The agent finds the helper exited without an outcome and launches one
    // resolve attempt, which continues from the service it stopped at.
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 480_000 });
    expect(job.status).toBe("succeeded");
    expect(job.outcome).toBe("committed");
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: start }),
    ).toHaveLength(2);
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: killedAt }),
    ).toHaveLength(1);
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "helper", since: start })
      .filter((call) => call.code === 0)
      .map((call) => call.args.at(-1));
    // What the killed helper verified is not replaced again.
    expect(new Set(recreated).size).toBe(recreated.length);
    expect(recreated).toContain("api");
    expect(recreated.at(-1)).toBe("ops-agent");
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
