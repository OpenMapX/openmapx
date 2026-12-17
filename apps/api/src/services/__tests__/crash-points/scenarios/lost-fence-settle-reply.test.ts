import { expect } from "vitest";
import { crashScenario } from "../scenario";

crashScenario({
  title: "a lost data-fence settle reply",
  name: "settles idempotently, reopens data admission and completes the change",
  enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1",
  timeout: 600_000,
  run: async (host) => {
    const path = /\/configuration-maintenance\/[^/]+\/settle$/;
    void host.dropReply("agent->dm", { method: "POST", path });
    const jobId = await host.queueDataManagerApply();
    const job = await host.waitForJob(jobId);
    expect(job.status).toBe("succeeded");
    const replies = host
      .requests("agent->dm")
      .filter(
        (request) => request.method === "POST" && path.test(request.path) && request.status === 200,
      );
    expect(replies[0]).toMatchObject({ dropped: true });
    expect(replies).toContainEqual(
      expect.objectContaining({ path: replies[0]?.path, dropped: false }),
    );
    expect((await host.submitDataJob()).status).toBe(200);
  },
});
