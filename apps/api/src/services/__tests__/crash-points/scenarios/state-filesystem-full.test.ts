import { expect } from "vitest";
import {
  crashScenario,
  publishDisable,
  recover,
  recoverTwice,
  resolveKilledWriter,
} from "../scenario";

crashScenario({
  title: "host state full after extension unload",
  name: "leaves a recoverable decision without duplicating the committed edit",
  enabled:
    process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" &&
    process.env.OPENMAPX_RUN_CRASH_DISK_TESTS === "1",
  host: { smallStateFilesystem: true },
  timeout: 300_000,
  run: async (host) => {
    await publishDisable(host, false);
    const start = host.mark();
    const held = host.blockDocker(
      { caller: "operator", command: "any", contains: "extension-host.js" },
      { after: true },
    );
    const running = await host.startOperator(recover);
    await Promise.race([
      held.entered,
      running.done.then((r) => {
        throw Error(r.stderr + r.stdout);
      }),
    ]);
    host.fillStateFilesystem();
    held.release();
    try {
      expect((await running.done).code).not.toBe(0);
    } finally {
      host.freeStateFilesystem();
    }
    expect(await host.extensionAuditCount()).toBe(1);
    // The failed write can also prevent the lease release. The command
    // has exited and the unload was observed, so the operator can resolve it.
    if (host.heldLeases().some((lease) => lease.ownerKind === "extension.recover"))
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
