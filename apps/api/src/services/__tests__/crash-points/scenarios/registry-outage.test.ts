import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The registry is unreachable when the operator's update downloads release N+1.
crashScenario({
  title: "a host update during a registry outage",
  name: "fails before its lease, backup and records, keeps every service on release N and is offered again",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    const before = host.runningImages();
    const start = host.mark();
    host.registryOutage(true);
    const refused = await host.applyUpdate({ backup: true });
    expect(refused.code, `${refused.stdout}\n${refused.stderr}`).toBe(1);
    expect(`${refused.stdout}\n${refused.stderr}`).toContain(
      "could not be pulled, so the update did not start",
    );

    // Nothing was recreated, started, recorded or backed up.
    expect(host.runningImages()).toEqual(before);
    expect(host.dockerEffects({ command: "compose", since: start })).toEqual([]);
    expect(host.operatorLaunches(start).map((launch) => launch.caller)).toEqual(["host-cli"]);
    expect(host.updateDirectories()).toEqual([]);
    expect(host.backupNames()).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
    expect((await host.submitDataJob()).status).toBe(200);

    host.registryOutage(false);
    const checked = await host.checkUpdate();
    expect(checked.releaseId).toBe(host.release.next);
  },
});
