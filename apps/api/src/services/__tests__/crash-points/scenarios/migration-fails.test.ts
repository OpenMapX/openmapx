import { expect } from "vitest";
import { crashScenario } from "../scenario";

// Release N+1 migrates the database, and its migration fails before it commits.
crashScenario({
  title: "a host update whose database migration fails",
  name: "ends contained with release N's API running again in its own container, no service recreated and its lease released",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  host: { migrates: true },
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    const api = host.serviceContainer("api");
    const headBefore = await host.migrationHead();
    host.failMigration();
    const applied = await host.applyUpdate({ timeoutMs: 600_000 });
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(1);
    expect(applied.outcome).toBe("contained");
    // The migration stopped the API; the restore started that same container again.
    expect(host.serviceContainer("api")).toMatchObject({ id: api?.id, status: "running" });
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    const update = host.update();
    expect(update).toMatchObject({ open: false, outcome: "contained" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(await host.migrationHead()).toBe(headBefore);
    expect(host.dockerEffects({ command: "compose up", since: start })).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
  },
});
