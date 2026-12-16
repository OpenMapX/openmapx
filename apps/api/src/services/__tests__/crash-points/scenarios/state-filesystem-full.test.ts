import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The agent's state filesystem fills up right after an effect started. The
// effect is a service recreate, as the API asks for one when it applies an
// extension service.
crashScenario({
  title: "an agent whose state filesystem is full after an effect",
  name: "never reports success, never repeats the effect and says why if it cannot start",
  enabled:
    process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" &&
    process.env.OPENMAPX_RUN_CRASH_DISK_TESTS === "1",
  timeout: 600_000,
  host: { smallStateFilesystem: true },
  run: async (host) => {
    const effect = host.blockDocker({ command: "compose", caller: "agent", service: "web" });
    const submitted = await host.submitAgentOperation(host.newOperationKey(), {
      kind: "service.recreate",
      serviceId: "web",
      expectedConfigurationRevisionId: host.currentRevision(),
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBeLessThan(300);
    const operationId = submitted.operationId as string;
    const entered = await effect.entered;
    host.fillStateFilesystem();
    effect.release();
    // The agent settles the operation, stops answering for it, or holds it
    // unfinished because it cannot record the outcome; the wait ends either way.
    let state: string | undefined;
    await host
      .waitUntil(
        async () => {
          const answer = await host.operation(operationId).catch(() => undefined);
          state = answer?.state;
          return (
            !answer ||
            answer.status >= 400 ||
            ["succeeded", "failed", "timed_out"].includes(state ?? "")
          );
        },
        90_000,
        "the recreate to settle",
      )
      .catch(() => undefined);
    expect(state).not.toBe("succeeded");
    host.freeStateFilesystem();
    await host.kill("agent");
    const restarted = await host.restart("agent").then(
      () => true,
      () => false,
    );
    if (!restarted) {
      // An agent that cannot start says why.
      expect(host.logs("agent")).toMatch(/ops-agent failed to start: \S/);
      return;
    }
    expect((await host.operation(operationId)).state).not.toBe("succeeded");
    expect(
      host.dockerEffects({
        caller: "agent",
        command: "compose",
        service: "web",
        since: entered.seq,
      }),
    ).toEqual([]);
  },
});
