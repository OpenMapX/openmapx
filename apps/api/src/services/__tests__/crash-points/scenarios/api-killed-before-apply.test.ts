import { expect } from "vitest";
import { crashScenario } from "../scenario";

// The API dies after saving the new configuration, before the agent applies
// it. Re-targeted (W04): updates no longer run through the API; the Admin
// platform configuration change still saves a candidate and asks the agent to
// render and apply it.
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
    const submitted = await host.changePlatformConfiguration({ backupRetentionDays: 14 });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    await render.entered;
    await host.kill("api");
    // The request never reached the agent.
    render.discard();
    await host.restart("api");
    // The restarted API resumes the job once the dead owner's claim has lapsed.
    const job = await host.waitForJob(submitted.jobId as string);
    expect(job.status).toBe("succeeded");
    expect(host.agentOperations("stack.render")).toHaveLength(1);
    const recreated = host
      .dockerEffects({ command: "compose up", caller: "helper", since: start })
      .map((call) => call.args.at(-1));
    expect(recreated).toEqual(["api", "ops-agent"]);
  },
});
