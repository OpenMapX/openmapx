import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Release N+1 migrates the database, and its API image is unhealthy after the
// migration; the operator fixes the cause and finishes from the host.
crashScenario({
  title: "a host update whose API is unhealthy after the migration, finished from the host",
  name: "ends partial on the committed generation with release N's agent, and update finish commits it",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    await host.checkUpdate();
    const fault = host.unhealthyAfterMigration("api");
    const applied = await host.applyUpdate({ backup: true, timeoutMs: 600_000 });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("partial");
    expect(applied.stdout).toContain(
      "The update is still open: run openmapx update status, then openmapx update finish or openmapx update revert.",
    );
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "partial" });
    // The apply settled its lease: the finish has nothing to wait for.
    expect(host.hostReleaseLeases()).toEqual([]);
    // No attempt is running. The update still fences data while the operator decides.
    expect(await host.releaseFence(update?.updateId)).toEqual({
      status: "prepared",
      outcome: null,
    });
    expect((await host.submitDataJob()).status).toBe(409);

    // The pointer stays on the generation the update committed (G1).
    expect(update?.committedRevisionId).not.toBeNull();
    expect(update?.committedRevisionId).not.toBe(update?.fromRevisionId);
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("next"));
    // The agent is recreated last, so release N's agent still runs.
    expect(host.serviceContainer("ops-agent")?.status).toBe("running");
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));

    fault.remove();
    const finish = await host.operator(["update", "finish"], { timeoutMs: 600_000 });
    expect(finish.code, `${finish.stdout}\n${finish.stderr}`).toBe(0);
    expect(finish.stdout).toContain("ended committed");
    const finished = host.update();
    expect(finished).toMatchObject({ open: false, outcome: "committed" });
    expect(finished?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "finish"]);
    expect(finished?.attempts.at(-1)).toMatchObject({ mode: "finish", launchedBy: "host-cli" });
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.serviceContainer("api")?.health).toBe("healthy");
    expect(host.hostReleaseLeases()).toEqual([]);
    expect(await host.releaseFence(update?.updateId)).toEqual({
      status: "settled",
      outcome: "applied",
    });
  },
});
