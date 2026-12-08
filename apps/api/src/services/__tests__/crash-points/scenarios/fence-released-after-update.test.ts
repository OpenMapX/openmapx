import { expect } from "vitest";
import type { CrashHost } from "../driver";
import { crashScenario } from "../scenario";

/** Submits an update whose helper launch waits while data-manager restarts,
 * checks that data jobs are refused meanwhile, and returns the ended job. */
async function updateAcrossDataManagerRestart(host: CrashHost) {
  const launch = host.blockDocker({ command: "helper launch", caller: "agent" });
  const submitted = await host.submitUpdate();
  expect(submitted.status).toBe(200);
  await launch.entered;
  expect((await host.submitDataJob()).status).toBe(409);
  await host.kill("dm");
  await host.restart("dm");
  expect((await host.submitDataJob()).status).toBe(409);
  launch.release();
  return host.waitForJob(submitted.jobId as string, { timeoutMs: 420_000 });
}

// The data-manager restarts while an update holds its data fence: once with
// an update the helper rolls back, then with one it commits.
crashScenario({
  title: "a data-manager restarted while its fence is held",
  name: "refuses data jobs until the update settles the fence, then admits them, after a rollback and after a commit",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    host.unhealthyAfterRecreate("api");
    const rolledBack = await updateAcrossDataManagerRestart(host);
    expect(rolledBack.status).toBe("failed");
    expect(rolledBack.outcome).toBe("rolled_back");
    expect((await host.submitDataJob()).status).toBe(200);

    const committed = await updateAcrossDataManagerRestart(host);
    expect(committed.status).toBe("succeeded");
    expect(committed.outcome).toBe("committed");
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
