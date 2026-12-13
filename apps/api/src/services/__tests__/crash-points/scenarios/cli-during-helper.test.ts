import { expect } from "vitest";
import { crashScenario } from "../scenario";

// An operator runs host lifecycle commands while their own update's release
// helper replaces services.
crashScenario({
  title: "host lifecycle commands while a host update replaces services",
  name: "exit non-zero without a Docker effect while the update holds its lease and succeed after it",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.checkUpdate();
    const apiRecreate = host.blockDocker({
      command: "compose up",
      caller: "operator",
      service: "api",
    });
    const apply = await host.startApply();
    await apiRecreate.entered;
    for (const action of ["start", "restart"]) {
      const before = host.mark();
      const cli = await host.operator(["services", action, "web"]);
      expect(cli.code, `services ${action}: ${cli.stderr}`).not.toBe(0);
      expect(host.dockerEffects({ caller: "operator", since: before })).toEqual([]);
    }
    apiRecreate.release();
    const applied = await apply.done;
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.outcome).toBe("committed");
    for (const action of ["start", "restart"]) {
      const cli = await host.operator(["services", action, "web"]);
      expect(cli.code, `services ${action}: ${cli.stdout}\n${cli.stderr}`).toBe(0);
    }
  },
});
