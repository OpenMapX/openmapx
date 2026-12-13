import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The operator's update is killed while the migration runs; the migration's
// transaction has not committed, and stopping its container rolls it back.
// Spec change (Updates §16.1, W04): the agent no longer resolves a host
// attempt to `contained`; the operator reverts it with the API down.
crashScenario({
  title: "a host update killed during an uncommitted migration",
  name: "stays open until update revert takes its lease over, restores the pre-update backup and returns to release N",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    const headBefore = await host.migrationHead();
    const killed = host.killOperatorDuringPhase("migrating", { migrationCommitted: false });
    const apply = await host.startApply({ backup: true, timeoutMs: 600_000 });
    expect(await killed).toBe(1);
    const ended = await apply.done;
    expect(ended.code, `${ended.stdout}\n${ended.stderr}`).toBeGreaterThanOrEqual(128);
    // Nothing resolved it: open, no outcome, its lease held, no helper launched.
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: null });
    expect(host.hostReleaseLeases()).toEqual([
      expect.objectContaining({ ownerKind: "release.apply" }),
    ]);
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    expect(host.backupNames()).toContain(`pre-update-${update?.updateId}`);

    expect(host.runningMigrations()).toHaveLength(1);
    const revert = await host.operator(["update", "revert", "--yes"], {
      apiDown: true,
      timeoutMs: 600_000,
    });
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain("Took over the lease of the interrupted attempt");
    expect(revert.stdout).toContain("ended reverted");
    expect(host.runningMigrations()).toEqual([]);
    const reverted = host.update();
    expect(reverted?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "revert"]);
    expect(reverted).toMatchObject({ open: false, outcome: "reverted" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(await host.migrationHead()).toBe(headBefore);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("current", "ops-agent"));
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(() => host.answers("api"), 180_000, "release N's API to answer");
  },
});
