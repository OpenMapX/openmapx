import { expect } from "vitest";
import { crashScenario } from "../scenario";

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
    const jobId = await host.queueDataManagerApply();
    await lost;
    expect((await host.submitDataJob()).status).toBe(409);
    const job = await host.waitForJob(jobId);
    expect(job.status).toBe("succeeded");
    expect(host.agentOperations("configurationMaintenance.prepare")).toHaveLength(1);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
