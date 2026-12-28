import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { checkAirQualityReleaseGates } from "./check-air-quality-release-gates.js";

function fixture(overrides: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-aq-gates-"));
  const statusDir = join(root, "scripts");
  const integrationDir = join(root, "integrations/example");
  mkdirSync(statusDir, { recursive: true });
  mkdirSync(integrationDir, { recursive: true });
  writeFileSync(
    join(integrationDir, "manifest.json"),
    JSON.stringify({ dataSources: [{ sourceId: "official-source" }] }),
  );
  writeFileSync(
    join(integrationDir, "fixture.json"),
    JSON.stringify({
      transcriptionChecksum: `sha256:${"a".repeat(64)}`,
      independentDerivation: { reviewer: "fixture reviewer" },
    }),
  );
  const fields = {
    air_quality_component: "base",
    status: "shipped",
    code_path: "integrations/example",
    manifest_paths: "integrations/example/manifest.json",
    manifest_source_ids: "official-source",
    standard_revision: "example-v1",
    terms_record: "https://example.test/terms",
    fixture_metadata: "integrations/example/fixture.json",
    focused_test: "pnpm test -- example",
    live_smoke_date: "2026-08-30",
    legal_approval: "not-required",
    blocker: "none",
    ...overrides,
  };
  writeFileSync(join(statusDir, "air-quality-release-status.json"), JSON.stringify([fields]));
  return root;
}

describe("air-quality release gate checker", () => {
  const reviewedAt = new Date("2026-08-30T00:00:00Z");

  it("accepts a shipped record through day 120 and requires a fresh review after that", () => {
    const root = fixture();
    const deadline = reviewedAt.getTime() + 120 * 86_400_000;
    expect(checkAirQualityReleaseGates(root, new Date(deadline))).toEqual([]);
    expect(checkAirQualityReleaseGates(root, new Date(deadline + 1)).join("\n")).toContain(
      "contract review is stale",
    );
  });

  it("rejects missing manifests and unknown source IDs", () => {
    const errors = checkAirQualityReleaseGates(
      fixture({
        manifest_paths: "integrations/example/missing.json",
        manifest_source_ids: "invented-source",
      }),
      reviewedAt,
    );
    expect(errors.join("\n")).toContain("manifest does not exist");
    expect(errors.join("\n")).toContain("unknown manifest source ID");
  });

  it("rejects fixture metadata without a checksum or reviewer", () => {
    const root = fixture();
    writeFileSync(join(root, "integrations/example/fixture.json"), JSON.stringify({}));
    const errors = checkAirQualityReleaseGates(root, reviewedAt).join("\n");
    expect(errors).toContain("snapshot checksum");
    expect(errors).toContain("reviewer");
  });

  it("rejects an absent legal decision", () => {
    const errors = checkAirQualityReleaseGates(fixture({ legal_approval: "" }), reviewedAt).join(
      "\n",
    );
    expect(errors).toContain("legal_approval");
  });

  it("rejects a matrix claim whose code path does not exist", () => {
    const errors = checkAirQualityReleaseGates(
      fixture({ code_path: "integrations/nonexistent" }),
      reviewedAt,
    ).join("\n");
    expect(errors).toContain("code path does not exist");
  });

  it("accepts an explicit blocked record with no provider code", () => {
    const root = fixture({
      status: "blocked",
      code_path: "none",
      manifest_paths: "none",
      manifest_source_ids: "none",
      fixture_metadata: "none",
      focused_test: "not-run-stop-gate",
      legal_approval: "missing",
      blocker: "The mandatory dataset-specific approval is absent.",
    });
    expect(checkAirQualityReleaseGates(root, reviewedAt)).toEqual([]);
  });

  it.each(["[]", "{}", "null", "not JSON", '[{"status":true}]'])(
    "rejects malformed or empty status data: %s",
    (contents) => {
      const root = fixture();
      writeFileSync(join(root, "scripts/air-quality-release-status.json"), contents);
      expect(checkAirQualityReleaseGates(root, reviewedAt).length).toBeGreaterThan(0);
    },
  );

  it("rejects duplicate components", () => {
    const root = fixture();
    const path = join(root, "scripts/air-quality-release-status.json");
    const [record] = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify([record, record]));
    expect(checkAirQualityReleaseGates(root, reviewedAt).join("\n")).toContain(
      "duplicate component",
    );
  });
});
