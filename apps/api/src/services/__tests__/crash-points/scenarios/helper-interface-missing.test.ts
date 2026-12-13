import { expect } from "vitest";
import { HELPER_VERSIONS_LABEL } from "../driver";
import { crashScenario } from "../scenario";

// Release N+1's release helper speaks only interface version 2, which
// release N cannot hand an update to.
crashScenario({
  title: "a host update whose release helper speaks no interface release N knows",
  name: "is refused by release N's launcher before it runs the candidate, records nothing and changes nothing",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    host.candidateHelperVersions("2");
    const refused = await host.applyUpdate({ backup: true, timeoutMs: 300_000 });
    expect(refused.code, `${refused.stdout}\n${refused.stderr}`).toBe(1);
    expect(refused.stderr).toContain("This release cannot be applied");
    // Release N's CLI read the helper label of N+1's operations-agent image
    // before it would have run itself again there.
    const candidate = host.releaseImageReference("next", "ops-agent");
    const labelReads = host
      .dockerCalls({ caller: "launcher", contains: HELPER_VERSIONS_LABEL, since: start })
      .filter((call) => call.args[0] === "image" && call.args[1] === "inspect");
    expect(labelReads.map((call) => call.args.at(-1))).toContain(candidate);
    expect(host.operatorLaunches(start)).toEqual([
      expect.objectContaining({
        caller: "host-cli",
        image: host.releaseImageReference("current", "ops-agent"),
      }),
    ]);
    expect(host.update()).toBeNull();
    expect(host.updateDirectories()).toEqual([]);
    expect(host.backupNames()).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    expect(host.dockerEffects({ command: "compose", since: start })).toEqual([]);
  },
});
