import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The update is cancelled while its data-fence settle is on the way.
crashScenario({
  title: "an update cancelled during the fence settle",
  name: "keeps the helper's outcome, begins no new effect, lets the settle finish and reopens data admission",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const settle = host.holdRequest("agent->dm", {
      method: "POST",
      path: /\/configuration-maintenance\/[^/]+\/settle$/,
    });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    // The release helper ended `committed` before the agent settles the fence.
    await settle.entered;
    const cancelled = await host.cancelJob(submitted.jobId as string);
    expect(cancelled.status).toBeLessThan(500);
    const cancelledAt = host.mark();
    settle.forward();
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 300_000 });
    expect(host.dockerEffects({ since: cancelledAt })).toEqual([]);
    // The outcome stands: nothing is rolled back after a cancel that came late.
    if (job.outcome !== undefined) expect(job.outcome).toBe("committed");
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
