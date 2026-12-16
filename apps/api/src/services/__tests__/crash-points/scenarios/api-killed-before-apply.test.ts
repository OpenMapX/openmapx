import { expect } from "vitest";
import { crashScenario } from "../scenario";

crashScenario({
  title: "an API killed between saving and applying a configuration",
  name: "continues with the same candidate and applies the generation once",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 900_000,
  run: async (host) => {
    const start = host.mark();
    const render = host.holdRequest("api->agent", {
      method: "POST",
      path: /^\/v1\/operations$/,
      kind: "stack.render",
    });
    const jobId = await host.queueDataManagerApply();
    await render.entered;
    await host.kill("api");
    // The request never reached the agent.
    render.discard();
    await host.restart("api");
    // The restarted API resumes the job once the dead owner's claim has lapsed.
    const job = await host.waitForJob(jobId);
    expect(job.status).toBe("succeeded");
    expect(host.agentOperations("stack.render")).toHaveLength(1);
    // This apply recreates only the coordinator.
    const recreated = host
      .dockerEffects({ command: "compose up", since: start })
      .filter((call) => !call.args.includes("--no-recreate"));
    for (const call of recreated) {
      expect(call.args).toEqual(expect.arrayContaining(["--force-recreate", "--no-deps"]));
    }
    expect(recreated.map((call) => [call.caller, call.args.at(-1)])).toEqual([
      ["agent", "data-manager"],
    ]);
  },
});
