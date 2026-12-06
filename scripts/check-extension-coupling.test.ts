import { describe, expect, it } from "vitest";
import { forbiddenReferences, scanRepository } from "./check-extension-coupling.ts";

describe("extension coupling policy check", () => {
  const everywhere: [string, string][] = [
    ["integration import", 'from "@integrations/crowd-reports/store"'],
    ["package", "@openmapx/openconditions-contrib-client"],
    ["integration route", "/api/integrations/crowd-reports/reports"],
  ];

  it.each(everywhere)("reports a hard-coded %s in source and in tests", (_, text) => {
    expect(forbiddenReferences("apps/api/src/x.ts", text)).toHaveLength(1);
    expect(forbiddenReferences("apps/api/src/__tests__/x.test.ts", text)).toHaveLength(1);
  });

  const outsideTests: [string, string][] = [
    ["environment variable", "env.OPENCONDITIONS_URL"],
    ["service id", '"openconditions-ingest"'],
    ["database role", "openconditions_contributions"],
    ["integration id", 'id === "crowd-reports"'],
  ];

  it.each(outsideTests)("reports a hard-coded %s outside tests only", (_, text) => {
    expect(forbiddenReferences("apps/api/src/x.ts", text)).toHaveLength(1);
    expect(forbiddenReferences("apps/api/src/__tests__/x.test.ts", text)).toEqual([]);
  });

  it("reports a schema-qualified call in a shell or SQL file", () => {
    expect(
      forbiddenReferences(
        "services/postgis/scripts/x.sh",
        "RETURN conditions.segment_flow(z, x, y, q);",
      ),
    ).toHaveLength(1);
  });

  it("ignores schema-qualified calls outside shell and SQL files", () => {
    expect(
      forbiddenReferences("apps/api/src/x.ts", "const out = conditions.segment_flow(z, x, y, q);"),
    ).toEqual([]);
  });

  it("accepts a comment that credits the upstream data model", () => {
    expect(
      forbiddenReferences(
        "packages/mobility-core/src/types/camera.ts",
        "/** The OpenConditions `camera_status` vocabulary. */",
      ),
    ).toEqual([]);
  });

  it("excludes out-of-scope paths", () => {
    expect(
      forbiddenReferences("docs/docs/guide.md", 'from "@integrations/openconditions"'),
    ).toEqual([]);
    expect(
      forbiddenReferences("release-notes/openconditions-extension.md", "OPENCONDITIONS_URL"),
    ).toEqual([]);
    expect(forbiddenReferences(".github/workflows/install-smoke.yml", '"openconditions"')).toEqual(
      [],
    );
    expect(
      forbiddenReferences("scripts/self-hosting-replay.ts", '"openconditions-ingest"'),
    ).toEqual([]);
  });

  it("finds nothing in the repository", () => {
    expect(scanRepository()).toEqual([]);
  });
});
