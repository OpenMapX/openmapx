import { expect } from "vitest";
import { crashScenario } from "../scenario";

// An administrator's configuration change is cancelled while its data-fence
// settle is on the way. Re-targeted (W04): updates no longer run through the
// API; the Admin platform configuration change still runs a configuration
// maintenance with a data fence, through the API's job and the agent.
crashScenario({
  title: "a configuration change cancelled during the fence settle",
  name: "keeps the change's outcome, begins no new effect, lets the settle finish and reopens data admission",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const before = host.currentRevision();
    const settle = host.holdRequest("agent->dm", {
      method: "POST",
      path: /\/configuration-maintenance\/[^/]+\/settle$/,
    });
    const submitted = await host.changePlatformConfiguration({ backupRetentionDays: 14 });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    // The configuration helper ended before the agent settles the fence.
    await settle.entered;
    const cancelled = await host.cancelJob(submitted.jobId as string);
    expect(cancelled.status).toBe(200);
    const cancelledAt = host.mark();
    settle.forward();
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 300_000 });
    expect(host.dockerEffects({ since: cancelledAt })).toEqual([]);
    // The outcome stands: nothing is rolled back after a cancel that came late.
    expect(job.outcome, JSON.stringify(job)).toBe("committed");
    expect(host.currentRevision()).not.toBeNull();
    expect(host.currentRevision()).not.toBe(before);
    expect(host.agentOperations("configurationMaintenance.prepare")).toHaveLength(1);
    expect(host.agentOperations("configurationMaintenance.settle")).toHaveLength(1);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
