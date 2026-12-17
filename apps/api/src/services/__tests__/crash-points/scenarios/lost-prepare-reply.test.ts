import { expect } from "vitest";
import { crashScenario, publishDisable, recover, recoverTwice } from "../scenario";

crashScenario({
  title: "extension reconciliation after publication",
  name: "finishes exactly once after the exec reply is lost",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 300_000,
  run: async (host) => {
    await publishDisable(host);
    const lost = host.blockDocker(
      { caller: "operator", command: "any", contains: "extension-host.js" },
      { after: true },
    );
    const running = await host.startOperator(recover);
    await lost.entered;
    expect(await host.extensionAuditCount()).toBe(1);
    lost.fail();
    expect((await running.done).code).not.toBe(0);
    await recoverTwice(host);
  },
});
