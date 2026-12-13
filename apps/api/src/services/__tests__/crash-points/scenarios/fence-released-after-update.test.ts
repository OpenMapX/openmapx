import { expect } from "vitest";
import type { CrashHost } from "../driver";
import { crashScenario } from "../scenario";

/**
 * Applies the update while its first service replacement waits and
 * data-manager restarts, checks that data jobs are refused meanwhile, and
 * returns the apply once it ended.
 */
async function updateAcrossDataManagerRestart(host: CrashHost) {
  await host.checkUpdate();
  const replacement = host.blockDocker({ command: "compose up", caller: "operator" });
  const apply = await host.startApply();
  await replacement.entered;
  // The update's lease holds data-manager: a data job is refused (409 while
  // the agent answers, 503 while it is replaced), never admitted.
  expect((await host.submitDataJob()).status).not.toBe(200);
  await host.kill("dm");
  await host.restart("dm");
  expect((await host.submitDataJob()).status).not.toBe(200);
  replacement.release();
  return apply.done;
}

// The data-manager restarts while a host update holds it: once with an
// update the helper rolls back, then with one it commits.
crashScenario({
  title: "a data-manager restarted while a host update holds it",
  name: "refuses data jobs until the update released its lease, then admits them, after a rollback and after a commit",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  // Each update is bounded by its waits: the apply within 420 s, which
  // includes the held replacement, two data job requests of up to 30 s each,
  // the data-manager's port within 30 s and its readiness within 180 s, and
  // the admission within 180 s: 2 × (420 + 60 + 210 + 180) s, plus each
  // update's check, which takes seconds.
  timeout: 2_000_000,
  run: async (host) => {
    host.unhealthyAfterRecreate("api");
    const rolledBack = await updateAcrossDataManagerRestart(host);
    expect(rolledBack.code, `${rolledBack.stdout}\n${rolledBack.stderr}`).toBe(1);
    expect(rolledBack.outcome).toBe("rolled_back");
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "data admission after the rollback",
    );

    const committed = await updateAcrossDataManagerRestart(host);
    expect(committed.code, `${committed.stdout}\n${committed.stderr}`).toBe(0);
    expect(committed.outcome).toBe("committed");
    expect(host.hostReleaseLeases()).toEqual([]);
    await host.waitUntil(
      async () => (await host.submitDataJob()).status === 200,
      180_000,
      "data admission after the commit",
    );
  },
});
