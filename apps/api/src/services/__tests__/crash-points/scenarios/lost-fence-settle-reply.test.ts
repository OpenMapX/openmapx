import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The data-manager's answer to the fence settle is lost. Re-targeted (W04):
// updates no longer settle the data fence; the Admin platform configuration
// change still does, through the agent.
crashScenario({
  title: "a lost data-fence settle reply",
  name: "settles idempotently, reopens data admission and completes the change",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const lost = host.dropReply("agent->dm", {
      method: "POST",
      path: /\/configuration-maintenance\/[^/]+\/settle$/,
    });
    const submitted = await host.changePlatformConfiguration({ backupRetentionDays: 14 });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    await lost;
    const job = await host.waitForJob(submitted.jobId as string);
    expect(job.status).toBe("succeeded");
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
