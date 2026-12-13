import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The operator's update is killed (its launcher container, which runs the
// release helper) while the migration's container still runs, after its
// transaction committed. Spec change (Updates §16.1, W04): the agent no
// longer resolves a host attempt; the operator finishes it with the API down.
crashScenario({
  title: "a host update killed after the migration committed",
  name: "stays open until update finish takes its lease over, continues from the database at the candidate's head and commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    const killed = host.killOperatorDuringPhase("migrating", { migrationCommitted: true });
    const apply = await host.startApply({ timeoutMs: 600_000 });
    expect(await killed).toBe(1);
    const ended = await apply.done;
    expect(ended.code, `${ended.stdout}\n${ended.stderr}`).toBeGreaterThanOrEqual(128);
    // Nothing resolved it: open, no outcome, its lease held, no helper launched.
    expect(host.update()).toMatchObject({ open: true, outcome: null });
    expect(host.hostReleaseLeases()).toEqual([
      expect.objectContaining({ ownerKind: "release.apply" }),
    ]);
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);

    const finish = await host.operator(["update", "finish"], {
      apiDown: true,
      timeoutMs: 600_000,
    });
    expect(finish.code, `${finish.stdout}\n${finish.stderr}`).toBe(0);
    expect(finish.stdout).toContain("Took over the lease of the interrupted attempt");
    expect(finish.stdout).toContain("ended committed");
    const update = host.update();
    expect(update?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "finish"]);
    expect(update).toMatchObject({ open: false, outcome: "committed" });
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("next"));
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(() => host.answers("api"), 180_000, "release N+1's API to answer");
  },
});
