import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The operator dies while the rollback backup is being written.
crashScenario({
  title: "a host update killed while it takes the pre-update backup",
  name: "leaves no update, only its staged attempt under its lease, which update status names and the next apply takes over before it commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    await host.checkUpdate();
    const dump = host.blockDocker({ command: "any", caller: "operator", contains: "pg_dump" });
    const apply = await host.startApply({ backup: true });
    await dump.entered;
    expect(await apply.kill()).toBe(1);
    // The dump's client died with the container.
    dump.fail("context canceled");
    const killed = await apply.done;
    expect(killed.code, `${killed.stdout}\n${killed.stderr}`).toBeGreaterThanOrEqual(128);

    // No update exists; the staged attempt names the lease, which still holds every service.
    expect(host.update()).toBeNull();
    const [staged] = host.stagedApplies();
    expect(await host.releaseFence(staged?.updateId)).toEqual({
      status: "prepared",
      outcome: null,
    });
    const container = staged?.attempt?.launcherContainerId;
    expect(container).toMatch(/^[a-f0-9]{64}$/);
    expect(host.hostReleaseLeases()).toEqual([
      expect.objectContaining({ ownerKind: "release.apply", leaseId: staged?.attempt?.leaseId }),
    ]);
    expect((await host.submitDataJob()).status).not.toBe(200);
    const status = await host.operator(["update", "status"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain(container as string);

    // The next apply takes the stopped attempt's lease over and commits.
    const applied = await host.applyUpdate({ backup: true, timeoutMs: 600_000 });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.outcome).toBe("committed");
    expect(host.update()?.updateId).toBe(applied.updateId);
    expect(await host.releaseFence(staged?.updateId)).toEqual({
      status: "settled",
      outcome: "unused",
    });
    expect(await host.releaseFence(applied.updateId ?? undefined)).toEqual({
      status: "settled",
      outcome: "applied",
    });
    expect(host.stagedApplies()).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "the data-manager to admit a data job",
    );
  },
});
