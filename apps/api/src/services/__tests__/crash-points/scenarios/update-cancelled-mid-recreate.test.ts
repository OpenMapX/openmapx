import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The operator stops the update (Ctrl-C: SIGTERM to the launcher container
// doing the work, never followed by SIGKILL) while its recreate of the API is
// in flight.
crashScenario({
  title: "a host update stopped during a recreate",
  name: "finishes the recreate in flight, replaces nothing more, rolls back to release N and releases its lease",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    const apiRecreate = host.blockDocker({
      command: "compose up",
      caller: "operator",
      service: "api",
    });
    const apply = await host.startApply();
    await apiRecreate.entered;
    expect(await apply.stop()).toBe(1);
    // The recreate in flight completes, and the helper begins no forward
    // effect after it.
    apiRecreate.release();
    const stopped = await apply.done;
    expect(stopped.code, `${stopped.stdout}\n${stopped.stderr}`).toBe(1);
    expect(stopped.outcome).toBe("rolled_back");
    expect(host.update()).toMatchObject({ open: false, outcome: "rolled_back" });
    // The database is unchanged and services were replaced: the helper
    // restores the original generation and recreates what it replaced from it.
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "operator", since: start })
      .map((call) => call.args.at(-1));
    // Forward, then back.
    expect(recreated.filter((service) => service === "api")).toHaveLength(2);
    expect(recreated).not.toContain("ops-agent");
    const images = host.runningImages();
    expect(images.api).toBe(host.releaseImageId("current", "api"));
    expect(images["data-manager"]).toBe(host.releaseImageId("current", "data-manager"));
    expect(images["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    // A rolled-back update is closed: its lease is released and data jobs are admitted.
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data-manager to admit a data job",
    );
  },
});
