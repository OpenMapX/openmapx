import { describe, expect, it } from "vitest";
import { forbiddenReferences } from "./check-extension-coupling.ts";

describe("extension coupling policy check", () => {
  const testPathForms: [string, string][] = [
    ["__tests__ directory", "apps/api/src/__tests__/helper.ts"],
    ["__fixtures__ directory", "apps/api/src/__fixtures__/sample.json"],
    ["fixtures directory", "apps/api/src/fixtures/sample.json"],
    ["*.test.* file", "apps/api/src/x.test.ts"],
  ];

  const everywhere: [string, string][] = [
    ["openconditions integration import", 'from "@integrations/openconditions/index"'],
    ["crowd-reports integration import", 'from "@integrations/crowd-reports/store"'],
    ["integration-openconditions package", "@openmapx/integration-openconditions"],
    ["integration-crowd-reports package", "@openmapx/integration-crowd-reports"],
    ["openconditions-contrib-client package", "@openmapx/openconditions-contrib-client"],
    ["openconditions integration route", "/api/integrations/openconditions/sources"],
    ["crowd-reports integration route", "/api/integrations/crowd-reports/reports"],
  ];

  it.each(everywhere)(
    "reports a hard-coded %s in source and in every test-path form",
    (_, text) => {
      expect(forbiddenReferences("apps/api/src/x.ts", text)).toHaveLength(1);
      for (const [, testFile] of testPathForms) {
        expect(forbiddenReferences(testFile, text)).toHaveLength(1);
      }
    },
  );

  const outsideTests: [string, string][] = [
    ["environment variable", "env.OPENCONDITIONS_URL"],
    ["ingest service id", '"openconditions-ingest"'],
    ["heavy ingest service id", '"openconditions-ingest-heavy"'],
    ["contributions service id", '"openconditions-contributions-api"'],
    ["federation service id", '"openconditions-federation"'],
    ["ingest database role", "openconditions_ingest"],
    ["suffixed ingest database role", "openconditions_ingest_heavy"],
    ["contributions database role", "openconditions_contributions"],
    ["suffixed contributions database role", "openconditions_contributions_reader"],
    ["openconditions integration id", 'id === "openconditions"'],
    ["crowd-reports integration id", 'id === "crowd-reports"'],
  ];

  it.each(outsideTests)("reports a hard-coded %s outside tests only", (_, text) => {
    expect(forbiddenReferences("apps/api/src/x.ts", text)).toHaveLength(1);
    for (const [, testFile] of testPathForms) {
      expect(forbiddenReferences(testFile, text)).toEqual([]);
    }
  });

  it.each([
    ["shell", "services/postgis/scripts/x.sh", "RETURN conditions.segment_flow(z, x, y, q);"],
    ["SQL", "services/postgis/migrations/x.sql", "SELECT conditions.segment_flow(z, x, y, q);"],
  ])("reports a schema-qualified call in a %s file", (_, file, sql) => {
    expect(forbiddenReferences(file, sql)).toHaveLength(1);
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

  it("names the administered service in one module and nowhere around it", () => {
    const named = '"openconditions-ingest"';
    const services = "packages/core/src/services";
    expect(forbiddenReferences(`${services}/conditions-administration.ts`, named)).toEqual([]);
    expect(forbiddenReferences(`${services}/compose-renderer.ts`, named)).not.toEqual([]);
    expect(forbiddenReferences("apps/api/src/routes/admin-conditions.ts", named)).not.toEqual([]);
  });
});
