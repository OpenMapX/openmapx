import { activityAdminOperations, serviceAdminOperations } from "@openmapx/core/api-contracts";
import { diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import { describe, expect, it } from "vitest";
import { HEALTH_STATES, healthFixture, healthReport } from "../../e2e/admin-health-fixtures.mts";

describe("Health journey fixtures", () => {
  it.each(["healthy", "failing", "running", "report", "attention", "empty", "unavailable"])(
    "renders %s with contract-valid answers",
    (state) => {
      expect(HEALTH_STATES).toContain(state);
      const storage = healthFixture(
        state,
        new URL("http://fixture/api/admin/system/storage"),
        "GET",
      );
      expect(storage).toBeDefined();
      const schema =
        storage?.status === 503
          ? serviceAdminOperations.getAdminSystemStorage.responses[503].schema
          : serviceAdminOperations.getAdminSystemStorage.responses[200].schema;
      expect(() => schema.parse(storage?.body)).not.toThrow();
      for (const status of ["active", "completed"]) {
        const list = healthFixture(
          state,
          new URL(
            `http://fixture/api/admin/jobs?source=application&type=system.diagnostics.collect&status=${status}&limit=5`,
          ),
          "GET",
        );
        const parsed = activityAdminOperations.listAdminActivityJobs.responses[200].schema.parse(
          list?.body,
        );
        if (state === "empty" && status === "completed") expect(parsed.jobs).toEqual([]);
        if (state === "running" && status === "active")
          expect(parsed.jobs[0]?.status).toBe("running");
        for (const entry of parsed.jobs) {
          const detail = healthFixture(
            state,
            new URL(`http://fixture/api/admin/jobs/${entry.id}?source=application`),
            "GET",
          );
          const job = activityAdminOperations.getAdminActivityJob.responses[200].schema.parse(
            detail?.body,
          );
          expect(job.result ?? {}).not.toHaveProperty("report");
          if (state === "report" && status === "completed")
            expect(job.result).toHaveProperty("reportSummary.sections.host", "unavailable");
          if (state === "failing" && status === "completed")
            expect(job.result).toHaveProperty("checks.0.status", "fail");
        }
      }
    },
  );

  it("leaves other Activity requests to their existing fixtures", () => {
    expect(
      healthFixture("report", new URL("http://fixture/api/admin/jobs?source=data-manager"), "GET"),
    ).toBeUndefined();
  });

  it("downloads a report that matches its preview", () => {
    expect(() => diagnosticsReportSchema.parse(healthReport())).not.toThrow();
    const list = healthFixture(
      "report",
      new URL(
        "http://fixture/api/admin/jobs?source=application&type=system.diagnostics.collect&status=completed",
      ),
      "GET",
    );
    const entries = activityAdminOperations.listAdminActivityJobs.responses[200].schema.parse(
      list?.body,
    );
    const detail = healthFixture(
      "report",
      new URL(`http://fixture/api/admin/jobs/${entries.jobs[0]?.id}`),
      "GET",
    );
    const parsed = activityAdminOperations.getAdminActivityJob.responses[200].schema.parse(
      detail?.body,
    );
    expect(parsed.result).toHaveProperty(
      "reportSummary.bytes",
      new TextEncoder().encode(JSON.stringify(healthReport())).length,
    );
    expect(parsed.result).toHaveProperty("reportSummary.logServices", ["valhalla", "demo"]);
  });
});
