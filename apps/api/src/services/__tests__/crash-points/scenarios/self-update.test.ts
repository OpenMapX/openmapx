import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The reference run every failure scenario is compared with.
crashScenario({
  title: "a self-update",
  name: "moves every role to release N+1 through one release helper and recreates the agent last",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const start = host.mark();
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    // The helper watches the replaced services for a minute before it commits.
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 420_000 });
    expect(job.status).toBe("succeeded");
    expect(job.outcome).toBe("committed");
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: start }),
    ).toHaveLength(1);
    const images = host.runningImages();
    expect(images.api).toBe(host.releaseImageId("next", "api"));
    expect(images["data-manager"]).toBe(host.releaseImageId("next", "data-manager"));
    expect(images["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "helper", since: start })
      .map((call) => call.args.at(-1));
    expect(recreated.at(-1)).toBe("ops-agent");
    expect(new Set(recreated).size).toBe(recreated.length);
    // The installation is usable afterwards: data jobs are admitted again.
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
