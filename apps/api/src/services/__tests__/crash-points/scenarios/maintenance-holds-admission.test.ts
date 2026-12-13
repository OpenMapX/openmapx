import { expect } from "vitest";
import { crashScenario } from "../scenario";

// A host update has published its records and holds its lease on every
// service while its first replacement is pending.
crashScenario({
  title: "a host update holding its lease",
  name: "refuses data jobs and host starts, also across a data-manager restart, and releases them once it ended",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    const replacement = host.blockDocker({ command: "compose up", caller: "operator" });
    const apply = await host.startApply();
    await replacement.entered;
    expect(host.update()).toMatchObject({ open: true, outcome: null });
    expect(host.hostReleaseLeases()).toEqual([
      expect.objectContaining({ ownerKind: "release.apply", state: "held" }),
    ]);

    expect((await host.submitDataJob()).status).not.toBe(200);
    const before = host.mark();
    const cli = await host.operator(["services", "start", "web"]);
    expect(cli.code).not.toBe(0);
    expect(host.dockerEffects({ caller: "operator", since: before })).toEqual([]);

    await host.kill("dm");
    await host.restart("dm");
    expect((await host.submitDataJob()).status).not.toBe(200);

    // The replacement never happens. The update does not commit, and it
    // starts no helper container.
    replacement.fail("Error response from daemon: failed to create task");
    const ended = await apply.done;
    expect(ended.code, `${ended.stdout}\n${ended.stderr}`).not.toBe(0);
    expect(ended.outcome).toBe("rolled_back");
    expect(host.update()?.open).toBe(false);
    expect(await host.releaseFence(host.update()?.updateId)).toEqual({
      status: "settled",
      outcome: "contained",
    });
    expect(host.dockerEffects({ command: "helper launch", since: before })).toEqual([]);
    // The rollback closed the update and settled its database fence.
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data-manager to admit a data job",
    );
  },
});
