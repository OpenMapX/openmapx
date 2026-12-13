import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The update's download is the operator's now (W04): the API no longer runs
// an update job, so the fault moved from the API to the operator's command,
// which dies while it pulls release N+1's images. The file keeps its name so
// the database test groups stay unchanged.
crashScenario({
  title: "a host update killed during its download",
  name: "leaves no update, lease or backup and changes nothing, and the next apply commits",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    await host.checkUpdate();
    const start = host.mark();
    // The candidate's own download, in its launcher container: its API image.
    const download = host.blockDocker({
      command: "pull",
      caller: "operator",
      contains: host.releaseImageReference("next", "api"),
    });
    const apply = await host.startApply({ backup: true });
    await download.entered;
    expect(await apply.kill()).toBe(1);
    download.fail("context canceled");
    const killed = await apply.done;
    expect(killed.code, `${killed.stdout}\n${killed.stderr}`).toBeGreaterThanOrEqual(128);

    // The download precedes the lease: nothing was recorded, held or backed up.
    expect(killed.updateId).toBeNull();
    expect(host.updateDirectories()).toEqual([]);
    expect(host.hostReleaseLeases()).toEqual([]);
    expect(host.backupNames()).toEqual([]);
    expect(host.dockerEffects({ command: "compose", since: start })).toEqual([]);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect((await host.submitDataJob()).status).toBe(200);
    const status = await host.operator(["update", "status"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain("No update is open");

    const applied = await host.applyUpdate();
    expect(applied.code, `${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.outcome).toBe("committed");
    expect(host.update()?.attempts.map((attempt) => attempt.mode)).toEqual(["apply"]);
    expect(host.runningImages().api).toBe(host.releaseImageId("next", "api"));
    expect(host.runningImages()["ops-agent"]).toBe(host.releaseImageId("next", "ops-agent"));
  },
});
