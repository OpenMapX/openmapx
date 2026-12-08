import { expect } from "vitest";
import { crashScenario } from "../scenario";

// After an update ended partial, an engine image of the original generation
// is removed from the host before the operator reverts.
crashScenario({
  title: "a revert after an engine image of the original generation was removed",
  name: "pulls the image again before its first step and ends reverted",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 1_200_000,
  host: { migrates: true },
  run: async (host) => {
    host.unhealthyAfterMigration("api");
    const submitted = await host.submitUpdate({ backup: true });
    expect(submitted.status).toBe(200);
    // A partial update is held for the operator: its job may stay unfinished.
    const job = await host.waitForJob(submitted.jobId as string, {
      timeoutMs: 600_000,
      until: (view) => view.terminal || view.outcome === "partial",
    });
    expect(job.outcome).toBe("partial");
    const update = host.update();
    expect(update).toMatchObject({ open: true, outcome: "partial" });
    // The maintenance settled: the host's revert has nothing to wait for.
    const attemptLeases = new Set(update?.attempts.map((attempt) => attempt.leaseId));
    await host.waitUntil(
      async () => !host.heldLeases().some((lease) => attemptLeases.has(lease.leaseId)),
      300_000,
      "the maintenance root to be released",
    );

    const image = host.engineImages().find((reference) => !reference.includes("postgis"));
    expect(image).toBeDefined();
    host.removeImage(image as string);
    expect(host.hasImage(image as string)).toBe(false);
    const before = host.mark();
    const revert = await host.runHostCli(["update", "revert", "--yes"]);
    expect(revert.code, `${revert.stdout}\n${revert.stderr}`).toBe(0);
    expect(revert.stdout).toContain(`Pulling ${image}`);
    expect(revert.stdout).toContain("ended reverted");
    // The pull comes before the revert's first change to the stack.
    const pull = host.dockerCalls({ command: "pull", caller: "host-cli", since: before });
    expect(pull.map((call) => call.args.at(-1))).toContain(image);
    const firstEffect = host
      .dockerEffects({ caller: "host-cli", since: before })
      .find((call) => !(call.args[0] === "pull" || call.args[0] === "image"));
    expect(firstEffect === undefined || firstEffect.seq > (pull[0]?.seq ?? Infinity)).toBe(true);
    expect(host.hasImage(image as string)).toBe(true);
    expect(host.update()).toMatchObject({ open: false, outcome: "reverted" });
    expect(host.currentRevision()).toBe(update?.fromRevisionId);
    expect(host.runningImages().api).toBe(host.releaseImageId("current", "api"));
    expect(await host.migrationHead()).toBe(host.releaseMigrationHead("current"));
  },
});
