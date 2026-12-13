import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The new operations agent, recreated last by the operator's update, starts
// but never becomes healthy.
crashScenario({
  title: "a host update whose recreated agent is unhealthy",
  name: "ends rolled back with release N's agent and API, the database unchanged and its lease released",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    const headBefore = await host.migrationHead();
    host.unhealthyAfterRecreate("ops-agent");
    const applied = await host.applyUpdate({ timeoutMs: 600_000 });
    // The agent was attempted: the helper recreated it from release N+1.
    expect(
      host
        .dockerEffects({ command: "compose up", caller: "operator", since: start })
        .map((call) => call.args.at(-1)),
    ).toContain("ops-agent");
    // No migration ran, so the database fingerprint is unchanged and the
    // update must roll back; partial is only for a changed fingerprint.
    expect(await host.migrationHead()).toBe(headBefore);
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("rolled_back");
    const update = host.update();
    expect(update?.outcome).toBe("rolled_back");
    const agent = host.serviceContainer("ops-agent");
    expect(agent).toMatchObject({ status: "running", health: "healthy" });
    expect(agent?.imageId).toBe(host.releaseImageId("current", "ops-agent"));
    // Release N runs again.
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.hostReleaseLeases()).toEqual([]);
  },
});
