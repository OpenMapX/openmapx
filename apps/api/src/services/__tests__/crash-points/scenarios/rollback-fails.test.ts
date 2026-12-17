import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The new API image is unhealthy, and recreating the API from release N
// during the rollback fails too.
crashScenario({
  title: "a host update whose rollback cannot recreate a service",
  name: "ends unknown with the update open and its lease released, and update revert returns to release N",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  run: async (host) => {
    await host.checkUpdate();
    host.unhealthyAfterRecreate("api");
    // The first recreate of the API is the update's; the second the rollback's.
    const rollback = host.blockDocker(
      { command: "compose up", caller: "operator", service: "api" },
      { skip: 1, timeoutMs: 480_000 },
    );
    const apply = await host.startApply({ backup: true, timeoutMs: 600_000 });
    await rollback.entered;
    rollback.fail("Error response from daemon: injected rollback failure");
    const applied = await apply.done;
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("unknown");
    expect(applied.stdout).toContain("The update is still open: run openmapx update status");
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "unknown" });
    // An unknown outcome still settles the lease the apply ran under.
    expect(host.hostReleaseLeases()).toEqual([]);
    // No attempt is running. The update still fences data while the operator decides.
    expect(await host.releaseFence(update?.updateId)).toEqual({
      status: "prepared",
      outcome: null,
    });
    // A failed rollback can leave the manager stopped. Even after a
    // restart the durable fence must still exclude data work.
    await host.kill("dm");
    await host.restart("dm");
    expect((await host.submitDataJob()).status).toBe(409);

    const revert = await host.operator(["update", "revert", "--yes"], { timeoutMs: 600_000 });
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain("ended reverted");
    expect(host.update()).toMatchObject({ open: false, outcome: "reverted" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    expect(host.hostReleaseLeases()).toEqual([]);
    expect(await host.releaseFence(update?.updateId)).toEqual({
      status: "settled",
      outcome: "contained",
    });
  },
});
