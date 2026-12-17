import { expect } from "vitest";
import { crashScenario, publishDisable, recover, recoverTwice } from "../scenario";

crashScenario({
  title: "API stopped before extension reconcile",
  name: "leaves the host decision available for retry",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 300_000,
  run: async (host) => {
    await publishDisable(host);
    const before = host.blockDocker({
      caller: "operator",
      command: "any",
      contains: "extension-host.js",
    });
    const running = await host.startOperator(recover);
    await before.entered;
    await host.kill("api");
    before.release();
    expect((await running.done).code).not.toBe(0);
    expect(await host.extensionAuditCount()).toBe(0);
    await host.restart("api");
    await recoverTwice(host);
  },
});
