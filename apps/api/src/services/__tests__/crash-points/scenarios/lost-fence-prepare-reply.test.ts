import { expect } from "vitest";
import { crashScenario, publishDisable, recover, recoverTwice } from "../scenario";

crashScenario({
  title: "a lost data-fence prepare reply",
  name: "settles the host decision with one consumer replacement after a lost prepare reply",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 300_000,
  run: async (host) => {
    await publishDisable(host, true);
    const start = host.mark();
    const lost = host.blockDocker(
      {
        caller: "operator",
        command: "any",
        contains: "INSERT INTO data_manager.configuration_fence",
      },
      { after: true, timeoutMs: 80000 },
    );
    const running = await host.startOperator(recover);
    await Promise.race([
      lost.entered,
      running.done.then((r) => {
        throw Error(r.stderr + r.stdout);
      }),
    ]);
    expect((await host.submitDataJob()).status).toBe(409);
    lost.fail();
    await running.done;
    await recoverTwice(host);
    expect(
      host.dockerEffects({
        caller: "operator",
        command: "compose up",
        service: "data-manager",
        since: start,
      }),
    ).toHaveLength(1);
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
