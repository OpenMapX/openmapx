import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The new API becomes healthy, then fails a healthcheck probe 30 s later,
// inside the helper's soak, which runs in the operator's process.
crashScenario({
  title: "a host update whose API fails a probe during the soak",
  name: "rolls back to release N and releases its lease",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    await host.checkUpdate();
    const headBefore = await host.migrationHead();
    host.failProbeAfter("api", 30_000);
    const applied = await host.applyUpdate({ timeoutMs: 600_000 });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("rolled_back");
    expect(applied.stdout).toContain("Failed service: api");
    const update = host.update();
    expect(update).toMatchObject({ outcome: "rolled_back", failedService: "api" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(await host.migrationHead()).toBe(headBefore);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    expect(host.hostReleaseLeases()).toEqual([]);
  },
});
