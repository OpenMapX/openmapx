import { expect } from "vitest";
import { crashScenario } from "../scenario";

// An operator runs host lifecycle commands while the release helper replaces services.
crashScenario({
  title: "host lifecycle commands while the helper runs",
  name: "exit busy without a Compose effect while the helper's lease child is held and succeed after the update",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const apiRecreate = host.blockDocker({
      command: "compose up",
      caller: "helper",
      service: "api",
    });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    await apiRecreate.entered;
    for (const action of ["start", "restart"]) {
      const before = host.mark();
      const cli = await host.cli(["services", action, "web"]);
      expect(cli.code, `services ${action}: ${cli.stderr}`).not.toBe(0);
      expect(host.dockerEffects({ caller: "host-cli", since: before })).toEqual([]);
    }
    apiRecreate.release();
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 420_000 });
    expect(job.status).toBe("succeeded");
    expect(job.outcome).toBe("committed");
    for (const action of ["start", "restart"]) {
      const cli = await host.cli(["services", action, "web"]);
      expect(cli.code, `services ${action}: ${cli.stderr}`).toBe(0);
    }
  },
});
