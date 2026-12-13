import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The host restarts while the operator's update replaces the API: the
// launcher containers and the operator's shell end with it. Spec change
// (Updates §16.1, W04): the agent that comes up no longer resolves a host
// attempt; the operator finishes it with the API down.
crashScenario({
  title: "a host restart during a host update's replacement",
  name: "leaves the update open under its lease, launches nothing, and update finish takes the lease over and commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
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
    const restartedAt = host.mark();
    await host.restartHost();
    // The update's Compose client went down with the host: the recreate never happens.
    apiRecreate.fail("context canceled");
    const ended = await apply.done;
    expect(ended.code, `${ended.stdout}\n${ended.stderr}`).toBeGreaterThanOrEqual(128);

    // The agent that came up observed the update and resolved nothing.
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: null });
    expect(update?.attempts.map((attempt) => attempt.mode)).toEqual(["apply"]);
    expect(host.hostReleaseLeases()).toEqual([
      expect.objectContaining({
        ownerKind: "release.apply",
        leaseId: update?.attempts[0]?.leaseId,
      }),
    ]);
    expect(host.dockerEffects({ command: "helper launch", since: restartedAt })).toEqual([]);
    const status = await host.operator(["update", "status"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain(
      `launcher container ${update?.attempts[0]?.launcherContainerId} has stopped`,
    );

    const finish = await host.operator(["update", "finish"], { apiDown: true });
    expect(finish.code, `${finish.stdout}\n${finish.stderr}`).toBe(0);
    expect(finish.stdout).toContain("Took over the lease of the interrupted attempt");
    expect(finish.stdout).toContain("ended committed");
    const finished = host.update();
    expect(finished?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "finish"]);
    expect(finished).toMatchObject({ open: false, outcome: "committed" });
    expect(host.currentRevision()).toBe(finished?.committedRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
  },
});
