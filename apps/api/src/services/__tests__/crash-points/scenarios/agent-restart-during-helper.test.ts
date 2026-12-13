import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The agent is killed and restarted while the operator's update, whose
// release helper runs in the operator's process, replaces services.
crashScenario({
  title: "an agent restarted while a host update replaces services",
  name: "lets the operator's update finish under its lease, launches nothing and is recreated last",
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
    const [lease] = host.hostReleaseLeases();
    expect(lease).toMatchObject({ ownerKind: "release.apply", state: "held" });
    await host.kill("agent");
    await host.restart("agent");
    // The restarted agent neither launched a helper nor took the host's lease.
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    expect(host.hostReleaseLeases().map((held) => held.leaseId)).toEqual([lease?.leaseId]);
    apiRecreate.release();
    const applied = await apply.done;
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.outcome).toBe("committed");
    expect(host.update()?.attempts.map((attempt) => attempt.mode)).toEqual(["apply"]);
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "operator", since: start })
      .map((call) => call.args.at(-1));
    expect(recreated.at(-1)).toBe("ops-agent");
    expect(new Set(recreated).size).toBe(recreated.length);
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    // The update released every service: data jobs are admitted again.
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data-manager to admit a data job",
    );
  },
});
