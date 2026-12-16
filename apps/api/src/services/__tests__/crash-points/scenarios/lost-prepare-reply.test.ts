import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The queued Data Manager Apply retains the intent needed to continue after
// the agent's answer to the maintenance prepare is lost and the API dies.
// Re-targeted (W06): the Admin no longer queues an Apply; an extension change
// that changes what Data Manager consumes still queues this one.
crashScenario({
  title: "a lost maintenance-prepare reply followed by an API restart",
  name: "returns the original operation and prepares one data fence",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    const interrupted = host.interruptMaintenancePrepare();
    const jobId = await host.queueDataManagerApply();
    await interrupted;
    expect((await host.submitDataJob()).status).toBe(409);
    await host.restart("api");
    // The restarted API resumes the job once the dead owner's claim has lapsed.
    const job = await host.waitForJob(jobId);
    expect(job.status, JSON.stringify(job)).toBe("succeeded");
    expect(host.agentOperations("configurationMaintenance.prepare")).toHaveLength(1);
    expect(host.agentOperations("configurationMaintenance.apply")).toHaveLength(1);
    const fencePrepares = host
      .requests("agent->dm")
      .filter(
        (request) =>
          request.method === "POST" && /\/configuration-maintenance\/prepare$/.test(request.path),
      );
    expect(fencePrepares).toHaveLength(1);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
