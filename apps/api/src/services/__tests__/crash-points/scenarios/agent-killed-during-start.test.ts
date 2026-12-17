import { expect } from "vitest";
import {
  crashScenario,
  publishDisable,
  recover,
  recoverTwice,
  resolveKilledWriter,
} from "../scenario";

crashScenario({
  title: "host launcher killed during consumer recreation",
  name: "observes the replacement and never starts it twice",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 300_000,
  run: async (host) => {
    await publishDisable(host, true);
    const start = host.mark();
    const held = host.blockDocker(
      { caller: "operator", command: "compose up", service: "data-manager" },
      { after: true },
    );
    const running = await host.startOperator(recover);
    await Promise.race([
      held.entered,
      running.done.then((r) => {
        throw Error(r.stderr + r.stdout);
      }),
    ]);
    await host.waitReady(["dm"]);
    expect((await host.submitDataJob()).status).toBe(409);
    await running.kill();
    held.fail();
    expect((await running.done).code).not.toBe(0);
    await resolveKilledWriter(host);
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
