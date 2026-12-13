import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The operator's update is killed (`docker kill` of the candidate's launcher
// container, whose process runs the release helper) between recreating
// data-manager and the API. Spec change (Updates §16.1, W04): nothing
// resolves a host attempt by itself any more; the operator finishes it.
crashScenario({
  title: "a host update killed mid-recreate",
  name: "stays open under its lease until the operator, with the API stopped, finishes it: the finish takes the lease over, replaces no service twice and commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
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
    expect(await apply.kill()).toBe(1);
    // The CLI's Compose client died with it: the recreate never happens.
    apiRecreate.fail("context canceled");
    const killed = await apply.done;
    expect(killed.code, `${killed.stdout}\n${killed.stderr}`).toBeGreaterThanOrEqual(128);
    expect(killed.outcome).toBeNull();

    // Nothing resolves it: the update stays open without an outcome, its
    // lease holds every service and the agent launched nothing.
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: null });
    expect(update?.attempts.map((attempt) => attempt.mode)).toEqual(["apply"]);
    const container = update?.attempts[0]?.launcherContainerId;
    expect(container).toMatch(/^[a-f0-9]{64}$/);
    expect(host.hostReleaseLeases()).toEqual([
      expect.objectContaining({
        ownerKind: "release.apply",
        leaseId: update?.attempts[0]?.leaseId,
      }),
    ]);
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    const status = await host.operator(["update", "status"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain(`launcher container ${container} has stopped`);
    expect(host.update()).toMatchObject({ open: true, outcome: null });

    const finish = await host.operator(["update", "finish"], { apiDown: true });
    expect(finish.code, `${finish.stdout}\n${finish.stderr}`).toBe(0);
    expect(finish.stdout).toContain("Took over the lease of the interrupted attempt");
    expect(finish.stdout).toContain("ended committed");
    const finished = host.update();
    expect(finished).toMatchObject({ open: false, outcome: "committed" });
    expect(finished?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "finish"]);
    expect(finished?.attempts[1]).toMatchObject({ launchedBy: "host-cli" });
    expect(finished?.attempts[1]?.launcherContainerId).toMatch(/^[a-f0-9]{64}$/);
    expect(finished?.attempts[1]?.launcherContainerId).not.toBe(container);
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "operator", since: start })
      .filter((call) => call.code === 0)
      .map((call) => call.args.at(-1));
    // What the killed attempt replaced is not replaced again.
    expect(new Set(recreated).size).toBe(recreated.length);
    expect(recreated).toContain("api");
    expect(recreated.at(-1)).toBe("ops-agent");
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(() => host.answers("api"), 180_000, "release N+1's API to answer");
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data-manager to admit a data job",
    );
  },
});
