import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The agent accepted an operation and dies before its effect took place: its
// Docker call is in flight and the daemon never carries it out. Re-targeted
// (W04): the update's image download no longer runs through the agent; an
// Admin service stop still does, and its first effect is the container stop.
crashScenario({
  title: "an agent killed before an accepted operation's effect",
  name: "never dispatches the operation again and never reports it succeeded",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const web = host.containerId("web");
    const start = host.mark();
    const effect = host.blockDocker({ command: "effect", caller: "agent", contains: web });
    const stopped = await host.serviceAction("web", "stop");
    expect(stopped.status).toBe(200);
    await effect.entered;
    const [operation] = host.agentOperations("service.stop");
    expect(operation).toBeDefined();
    await host.kill("agent");
    const killedAt = host.mark();
    // The agent's Docker client died with it: the stop never happens.
    effect.fail("context canceled");
    await host.restart("agent");

    const job = await host.settledJob(stopped.jobId as string, 60_000);
    const state = await host.operation(operation?.operationId as string);
    // Failed without an effect, or held for the operator; never succeeded.
    expect(job.status).not.toBe("succeeded");
    expect(["failed", "recovery_required"]).toContain(state.state);
    // Whatever the API asked again was under the same key: still one operation.
    expect(host.agentOperations("service.stop")).toHaveLength(1);
    // Nothing of the stop ran after the agent came back, and web still runs.
    expect(host.dockerEffects({ contains: web, since: killedAt })).toEqual([]);
    expect(host.dockerEffects({ caller: "agent", contains: web, since: start })).toEqual([
      expect.objectContaining({ code: 1 }),
    ]);
    expect(host.serviceContainer("web")).toMatchObject({ id: web, status: "running" });
  },
});
