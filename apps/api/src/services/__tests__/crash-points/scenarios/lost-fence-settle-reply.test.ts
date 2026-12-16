import { expect } from "vitest";
import { crashScenario } from "../scenario";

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
    const jobId = await host.queueDataManagerApply();
    await lost;
    const job = await host.waitForJob(jobId);
    expect(job.status).toBe("succeeded");
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
