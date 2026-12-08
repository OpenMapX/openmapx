import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The update is cancelled while the helper's recreate of the API is in flight.
crashScenario({
  title: "an update cancelled during a recreate",
  name: "finishes the recreate in flight, replaces nothing more and rolls back to release N",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const start = host.mark();
    const apiRecreate = host.blockDocker({
      command: "compose up",
      caller: "helper",
      service: "api",
    });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    await apiRecreate.entered;
    const cancelled = await host.cancelJob(submitted.jobId as string);
    expect(cancelled.status).toBeLessThan(500);
    const releasedAt = host.mark();
    // The cancel turns the helper's lease child `cancel_pending`: the recreate
    // in flight completes, and the helper begins no forward effect after it.
    apiRecreate.release();
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 300_000 });
    expect(job.status).not.toBe("succeeded");
    // A job that ends with the helper's outcome rather than as cancelled names it.
    if (job.status === "failed") expect(job.outcome).toBe("rolled_back");
    // The database is unchanged and services were replaced: the helper
    // restores the original generation and recreates what it replaced from it.
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "helper", since: start })
      .map((call) => call.args.at(-1));
    // Forward, then back.
    expect(recreated.filter((service) => service === "api")).toHaveLength(2);
    expect(recreated).not.toContain("ops-agent");
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: releasedAt }),
    ).toEqual([]);
    const images = host.runningImages();
    expect(images.api).toBe(host.releaseImageId("current", "api"));
    expect(images["data-manager"]).toBe(host.releaseImageId("current", "data-manager"));
    expect(images["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    // A rolled-back update is closed: its targets and data fence are released.
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
