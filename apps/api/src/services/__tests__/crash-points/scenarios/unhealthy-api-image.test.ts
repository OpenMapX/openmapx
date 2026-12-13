import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The API's new image starts but never becomes healthy.
crashScenario({
  title: "a host update whose API image is unhealthy",
  name: "stops before the agent, rolls back to release N, releases its lease and is offered again",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    host.unhealthyAfterRecreate("api");
    const applied = await host.applyUpdate({ timeoutMs: 300_000 });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("rolled_back");
    expect(applied.stdout).toContain(
      `${host.release.current} still runs. Fix the reported cause, then run openmapx update check again.`,
    );
    expect(host.update()).toMatchObject({ open: false, outcome: "rolled_back" });
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "operator", since: start })
      .map((call) => call.args.at(-1));
    // The agent is recreated last; it is not replaced after a failed service.
    expect(recreated).not.toContain("ops-agent");
    // The database is unchanged, so the API is recreated from release N again.
    expect(recreated.filter((service) => service === "api")).toHaveLength(2);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    // A rolled-back update is closed: its lease is released and the release is offered again.
    expect(host.hostReleaseLeases()).toEqual([]);
    expect((await host.checkUpdate()).releaseId).toBe(host.release.next);
  },
});
