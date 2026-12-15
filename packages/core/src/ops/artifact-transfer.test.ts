import { expect, it } from "vitest";
import { artifactExportOperationSchema, artifactImportOperationSchema } from "./artifact-transfer";

it("defines a bounded import without caller paths or stop assertions", () => {
  const valid = {
    kind: "artifactTransfer.import",
    stageId: "00000000-0000-4000-8000-000000000001",
    ownerId: "host-cli",
    expectedSha256: "a".repeat(64),
    previewFingerprint: "b".repeat(64),
    expectedCurrentRevisionId: null,
  };
  expect(artifactImportOperationSchema.safeParse(valid).success).toBe(true);
  expect(
    artifactImportOperationSchema.safeParse({ ...valid, consumersStopped: true }).success,
  ).toBe(false);
});

it("exports only named prepared targets under an exact artifact fingerprint", () => {
  const valid = {
    kind: "artifactTransfer.export",
    serviceId: "osrm",
    ownerId: "host-cli",
    expectedArtifactFingerprint: "a".repeat(64),
  };
  expect(artifactExportOperationSchema.safeParse(valid).success).toBe(true);
  expect(artifactExportOperationSchema.safeParse({ ...valid, serviceId: "redis" }).success).toBe(
    false,
  );
  expect(artifactExportOperationSchema.safeParse({ ...valid, path: "/arbitrary" }).success).toBe(
    false,
  );
});
