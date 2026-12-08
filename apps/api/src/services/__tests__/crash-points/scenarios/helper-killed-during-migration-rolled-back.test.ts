import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The release helper dies while the migration runs; the migration's
// transaction has not committed, and stopping its container rolls it back.
crashScenario({
  title: "an update whose helper is killed during an uncommitted migration",
  name: "is resolved from the unchanged database fingerprint and ends contained",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  host: { migrates: true },
  run: async (host) => {
    const start = host.mark();
    const headBefore = await host.migrationHead();
    const killed = host.killHelperDuringPhase("migrating", { migrationCommitted: false });
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    expect(await killed).toBe(1);
    const killedAt = host.mark();
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 600_000 });
    expect(job.outcome).toBe("contained");
    // The agent launched one resolve attempt for the killed one.
    expect(
      host.dockerEffects({ command: "helper launch", caller: "agent", since: killedAt }),
    ).toHaveLength(1);
    const update = host.update();
    expect(update?.attempts.map((attempt) => attempt.mode)).toEqual(["apply", "resolve"]);
    expect(update?.outcome).toBe("contained");
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(await host.migrationHead()).toBe(headBefore);
    expect(host.dockerEffects({ command: "compose up", since: start })).toEqual([]);
    expect(host.serviceContainer("api")?.status).toBe("running");
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
  },
});
