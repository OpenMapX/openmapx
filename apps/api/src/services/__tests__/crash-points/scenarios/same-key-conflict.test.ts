import { expect } from "vitest";
import { crashScenario } from "../scenario";

// An operation key names one body; a different body under it is a conflict.
crashScenario({
  title: "an operation key reused with another body",
  name: "is refused as a conflict and runs nothing for the second body",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    // We call the agent directly. Stop the API's startup reconciliation and
    // periodic probes, then clear any inspection already running in the agent.
    await host.kill("api");
    await host.restart("agent");

    const key = host.newOperationKey();
    const follow = host.blockDocker({ caller: "agent", command: "any", contains: "--follow" });
    const first = await host.submitAgentOperation(key, {
      kind: "service.logs.follow",
      serviceId: "well-known",
      tail: 10,
      maxDurationSeconds: 5,
    });
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    expect(first.operationId).toBeDefined();
    // Admission returns before the first body's Docker reads. Wait for its
    // final call (docker logs --follow) to reach the engine before counting.
    await follow.entered;
    follow.release();
    const before = host.mark();
    const second = await host.submitAgentOperation(key, {
      kind: "service.logs.follow",
      serviceId: "traefik",
      tail: 10,
      maxDurationSeconds: 5,
    });
    expect(second.status).toBe(409);
    // Not even a read: `dockerEffects` counts only state-changing commands.
    expect(host.dockerCalls({ caller: "agent", since: before })).toEqual([]);
    // The same body under the same key is the original operation, not a new one.
    const again = await host.submitAgentOperation(key, {
      kind: "service.logs.follow",
      serviceId: "well-known",
      tail: 10,
      maxDurationSeconds: 5,
    });
    expect(again.status).toBeLessThan(300);
    expect(again.operationId).toBe(first.operationId);
  },
});
