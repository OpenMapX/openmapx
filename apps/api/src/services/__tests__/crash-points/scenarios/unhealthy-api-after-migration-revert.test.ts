import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Release N+1 migrates the database, and its API image is unhealthy after the
// migration; the operator stops the API and reverts from the host.
crashScenario({
  title:
    "a host update whose API is unhealthy after the migration, reverted from the host with the API down",
  name: "ends partial, and update revert returns to release N's generation, API and database head and releases every lease",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    await host.checkUpdate();
    host.unhealthyAfterMigration("api");
    const applied = await host.applyUpdate({ backup: true, timeoutMs: 600_000 });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("partial");
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "partial" });
    // The apply settled its lease: the revert has nothing to wait for.
    expect(host.hostReleaseLeases()).toEqual([]);
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("next"));

    // Fail the first publication after the pointer rename, then resume on the same target.
    const unblock = host.blockSelectionWrite();
    const interrupted = await host.operator(["update", "revert", "--yes"], {
      apiDown: true,
      timeoutMs: 600_000,
    });
    expect(interrupted.code).not.toBe(0);
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.update()).toMatchObject({ open: true, outcome: "unknown" });
    unblock();
    const revert = await host.operator(["update", "revert", "--yes"], { timeoutMs: 600_000 });
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain("ended reverted");
    expect(host.selectionMatchesCurrent()).toBe(true);
    const reverted = host.update();
    expect(reverted).toMatchObject({ open: false, outcome: "reverted" });
    expect(reverted?.attempts.at(-1)).toMatchObject({ mode: "revert", launchedBy: "host-cli" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.serviceContainer("api")).toMatchObject({ status: "running", health: "healthy" });
    await host.waitUntil(() => host.answers("api"), 180_000, "release N's API to answer");
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("current"));
    expect(host.heldLeases()).toEqual([]);
  },
});
