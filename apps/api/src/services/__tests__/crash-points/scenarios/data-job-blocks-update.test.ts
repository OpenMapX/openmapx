import { expect } from "vitest";
import { crashScenario } from "../scenario";

// A long data job runs when an operator applies an update.
crashScenario({
  title: "a host update applied while a data job runs",
  name: "is refused as busy before any record, backup or stack change and applies once the data job ended",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    await host.startLongDataJob();
    await host.checkUpdate();
    const start = host.mark();
    const refused = await host.applyUpdate({ backup: true });
    expect(refused.code, `${refused.stdout}\n${refused.stderr}`).not.toBe(0);
    expect(`${refused.stdout}\n${refused.stderr}`).toMatch(/Target data-manager is busy/);
    // The download precedes the lease; nothing after it ran.
    expect(refused.updateId).toBeNull();
    expect(host.updateDirectories()).toEqual([]);
    expect(host.backupNames()).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
    expect(host.dockerEffects({ command: "compose", since: start })).toEqual([]);
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    host.finishLongDataJob();
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data job to end",
    );
    const applied = await host.applyUpdate();
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.outcome).toBe("committed");
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
  },
});
