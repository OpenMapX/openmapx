import { expect } from "vitest";
import { crashScenario } from "../scenario";

crashScenario({
  title: "a configuration change cancelled during the fence settle",
  name: "keeps the change's outcome, begins no new effect, lets the settle finish and reopens data admission",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const settle = host.holdRequest("agent->dm", {
      method: "POST",
      path: /\/configuration-maintenance\/[^/]+\/settle$/,
    });
    const jobId = await host.queueDataManagerApply();
    await settle.entered;
    const cancelled = await host.cancelJob(jobId);
    expect(cancelled.status).toBe(200);
    const cancelledAt = host.mark();
    settle.forward();
    const job = await host.waitForJob(jobId, { timeoutMs: 300_000 });
    expect(host.dockerEffects({ since: cancelledAt })).toEqual([]);
    // The outcome stands: nothing is rolled back after a cancel that came late.
    expect(job.outcome, JSON.stringify(job)).toBe("committed");
    expect(host.currentRevision()).not.toBeNull();
    expect(host.agentOperations("configurationMaintenance.prepare")).toHaveLength(1);
    expect(host.agentOperations("configurationMaintenance.settle")).toHaveLength(1);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
