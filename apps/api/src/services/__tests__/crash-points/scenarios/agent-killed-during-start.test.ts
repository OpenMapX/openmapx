import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The agent dies while a Compose effect it started is in flight. Re-targeted
// (W06): the Admin no longer starts services; the agent still starts one
// when the extension installer asks it to.
crashScenario({
  title: "an agent killed while its service start is in flight",
  name: "never starts the service a second time and keeps the target held",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    await host.stopService("web");

    const start = host.mark();
    const effect = host.blockDocker({ command: "compose", caller: "agent", service: "web" });
    const submitted = await host.submitAgentOperation(host.newOperationKey(), {
      kind: "service.start",
      serviceId: "web",
      expectedConfigurationRevisionId: host.currentRevision(),
    });
    expect(submitted.status, JSON.stringify(submitted.body)).toBeLessThan(300);
    await effect.entered;
    await host.kill("agent");
    // The engine finishes the in-flight call, as a daemon finishes a request
    // whose client went away.
    effect.release();
    await host.restart("agent");

    // The agent settles the start or holds it unfinished; it never succeeds.
    let state: string | undefined;
    await host
      .waitUntil(
        async () => {
          state = (await host.operation(submitted.operationId as string)).state;
          return ["succeeded", "failed", "timed_out"].includes(state ?? "");
        },
        60_000,
        "the interrupted start to settle",
      )
      .catch(() => undefined);
    expect(state).not.toBe("succeeded");
    // Exactly one Compose effect on web: the one in flight when the agent died.
    expect(host.dockerEffects({ command: "compose", service: "web", since: start })).toHaveLength(
      1,
    );

    // The target stays held: a host start is refused and changes nothing.
    const before = host.mark();
    const cli = await host.cli(["services", "start", "web"]);
    expect(cli.code).not.toBe(0);
    expect(host.dockerEffects({ command: "compose", since: before })).toEqual([]);
  },
});
