import { expect } from "vitest";
import { crashScenario } from "../scenario";

// After a host update ended partial, an engine image of the original
// generation is removed from the host before the operator reverts.
crashScenario({
  title: "a revert after an engine image of the original generation was removed",
  name: "pulls the image again before its first step and ends reverted",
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

    const image = host.engineImages().find((reference) => !reference.includes("postgis"));
    expect(image).toBeDefined();
    host.removeImage(image as string);
    expect(host.hasImage(image as string)).toBe(false);
    const before = host.mark();
    const revert = await host.operator(["update", "revert", "--yes"], { timeoutMs: 600_000 });
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain(`Pulling ${image}`);
    expect(revert.stdout).toContain("ended reverted");
    // The pull comes before the revert's first change to the stack.
    const pull = host.dockerCalls({ command: "pull", caller: "operator", since: before });
    expect(pull.map((call) => call.args.at(-1))).toContain(image);
    expect(pull.length).toBeGreaterThan(0);
    // The first other change by any caller follows the pull.
    const pulls = new Set(host.dockerCalls({ command: "pull", since: before }).map((c) => c.seq));
    const firstEffect = host.dockerEffects({ since: before }).find((call) => !pulls.has(call.seq));
    expect(firstEffect).toBeDefined();
    expect(firstEffect?.seq).toBeGreaterThan(pull[0]?.seq ?? Infinity);
    expect(host.hasImage(image as string)).toBe(true);
    expect(host.update()).toMatchObject({ open: false, outcome: "reverted" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("current"));
  },
});
