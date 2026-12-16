import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The agent accepted an operation and dies before its effect took place: its
// Docker call is in flight and the daemon never carries it out. Re-targeted
// (W06): the Admin no longer starts or stops services; a service recreate, as
// the API asks for one when it applies an extension service, still runs
// through the agent, and its first effect is the Compose call that replaces
// the container.
crashScenario({
  title: "an agent killed before an accepted operation's effect",
  name: "never dispatches the operation again and never reports it succeeded",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const web = host.containerId("web");
    const start = host.mark();
    const effect = host.blockDocker({ command: "compose", caller: "agent", service: "web" });
    const submitted = await host.submitAgentOperation(host.newOperationKey(), {
      kind: "service.recreate",
      serviceId: "web",
      expectedConfigurationRevisionId: host.currentRevision(),
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBeLessThan(300);
    await effect.entered;
    await host.kill("agent");
    const killedAt = host.mark();
    // The agent's Docker client died with it: the recreate never happens.
    effect.fail("context canceled");
    await host.restart("agent");

    let state: string | undefined;
    await host.waitUntil(
      async () => {
        state = (await host.operation(submitted.operationId as string)).state;
        return ["succeeded", "failed", "timed_out"].includes(state ?? "");
      },
      60_000,
      "the interrupted recreate to settle",
    );
    // Failed without an effect; never succeeded.
    expect(state).not.toBe("succeeded");
    // Nothing of the recreate ran after the agent came back, and web still runs.
    expect(host.dockerEffects({ command: "compose", service: "web", since: killedAt })).toEqual([]);
    expect(
      host.dockerEffects({ caller: "agent", command: "compose", service: "web", since: start }),
    ).toEqual([expect.objectContaining({ code: 1 })]);
    expect(host.serviceContainer("web")).toMatchObject({ id: web, status: "running" });
  },
});
