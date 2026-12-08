import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The release helper dies while the migration's container still runs, after
// its transaction committed.
crashScenario({
  title: "an update whose helper is killed after the migration committed",
  name: "is resolved from the database at the candidate's head, continues the replacement and commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  host: { migrates: true },
  run: async (host) => {
    const killed = host.killHelperDuringPhase("migrating", { migrationCommitted: true });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    expect(await killed).toBe(1);
    const killedAt = host.mark();
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 600_000 });
    expect(job.status).toBe("succeeded");
    expect(job.outcome).toBe("committed");
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: killedAt }),
    ).toHaveLength(1);
    const update = host.update();
    expect(update?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "resolve"]);
    expect(update?.outcome).toBe("committed");
    expect(host.currentRevision()).toBe(update?.committedRevisionId);
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("next"));
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
  },
});
