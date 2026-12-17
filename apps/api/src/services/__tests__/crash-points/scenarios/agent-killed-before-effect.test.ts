import { expect } from "vitest";
import {
  crashScenario,
  publishDisable,
  recover,
  recoverTwice,
  resolveKilledWriter,
} from "../scenario";

crashScenario({
  title: "host launcher killed before extension reconcile",
  name: "replays the published decision after lease resolution",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 300_000,
  run: async (host) => {
    await publishDisable(host, false);
    const start = host.mark();
    const held = host.blockDocker(
      { caller: "operator", command: "any", contains: "extension-host.js" },
      {},
    );
    const running = await host.startOperator(recover);
    await Promise.race([
      held.entered,
      running.done.then((r) => {
        throw Error(r.stderr + r.stdout);
      }),
    ]);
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
    ).toHaveLength(0);
  },
});
