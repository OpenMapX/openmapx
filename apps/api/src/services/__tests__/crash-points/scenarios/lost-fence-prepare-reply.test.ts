import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The data-manager's answer to the fence prepare is lost. Re-targeted (W04):
// updates no longer prepare the data fence; the Admin platform configuration
// change still does, through the agent.
crashScenario({
  title: "a lost data-fence prepare reply",
  name: "keeps one fence, refuses data jobs while it is held and completes the change",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const lost = host.dropReply("agent->dm", {
      method: "POST",
      path: /\/configuration-maintenance\/prepare$/,
    });
    const submitted = await host.changePlatformConfiguration({ backupRetentionDays: 14 });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    await lost;
    expect((await host.submitDataJob()).status).toBe(409);
    const job = await host.waitForJob(submitted.jobId as string);
    expect(job.status).toBe("succeeded");
    expect(host.agentOperations("configurationMaintenance.prepare")).toHaveLength(1);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
