import { expect } from "vitest";
import { HELPER_VERSIONS_LABEL, RELEASE_REFUSED_MESSAGE } from "../driver";
import { crashScenario } from "../scenario";

// Release N+1's release helper speaks only interface version 2, which
// release N's agent cannot launch.
crashScenario({
  title: "an update whose release helper speaks no interface the agent knows",
  name: "fails with the release refusal before any update record or change",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const start = host.mark();
    host.candidateHelperVersions("2");
    const submitted = await host.submitUpdate();
    expect(submitted.status).toBe(200);
    const job = await host.waitForJob(submitted.jobId as string, { timeoutMs: 300_000 });
    expect(job.status).toBe("failed");
    // The job carries the public text of the release refusal class, not
    // just any failure.
    expect(job.error).toBe(RELEASE_REFUSED_MESSAGE);
    // The agent refused the candidate's images as a release it cannot apply.
    const refused: (string | undefined)[] = [];
    for (const operation of host.agentOperations("release.images.pull"))
      refused.push((await host.operation(operation.operationId)).errorClass);
    expect(refused).toContain("release_refused");
    // It read the helper label of release N+1's agent image before it refused.
    const labelReads = host
      .dockerCalls({
        command: "any",
        caller: "agent",
        contains: HELPER_VERSIONS_LABEL,
        since: start,
      })
      .filter((call) => call.args[0] === "image" && call.args[1] === "inspect");
    expect(labelReads.map((call) => call.args.at(-1))).toContain(
      host.releaseImageId("next", "ops-agent"),
    );
    expect(host.update()).toBeNull();
    expect(host.dockerEffects({ command: "helper launch", since: start })).toEqual([]);
    expect(host.dockerEffects({ command: "compose up", since: start })).toEqual([]);
  },
});
