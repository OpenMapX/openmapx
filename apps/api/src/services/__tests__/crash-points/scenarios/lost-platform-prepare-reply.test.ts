import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Before the save, a platform change needs the original request's commit
// participant. Recovery can release its preparation but cannot replay the write.
crashScenario({
  title: "a lost platform prepare reply followed by an API restart before saving",
  name: "abandons the one preparation, keeps the original revision and reopens data admission",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    const before = host.currentRevision();
    expect(before).not.toBeNull();
    const interrupted = host.interruptMaintenancePrepare();
    const submitted = await host.changePlatformConfiguration({ backupRetentionDays: 14 });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    await interrupted;
    expect((await host.submitDataJob()).status).toBe(409);
    await host.restart("api");
    const job = await host.waitForJob(submitted.jobId as string);
    expect(job).toMatchObject({ status: "failed", outcome: "not_committed" });
    expect(host.agentOperations("configurationMaintenance.prepare")).toHaveLength(1);
    expect(host.agentOperations("configurationMaintenance.apply")).toHaveLength(0);
    expect(host.agentOperations("configurationMaintenance.settle")).toHaveLength(1);
    expect(host.currentRevision()).toBe(before);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
