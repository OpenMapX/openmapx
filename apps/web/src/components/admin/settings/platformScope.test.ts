import type { AdminPlatformPreview } from "@openmapx/core/api-contracts";
import { expect, it } from "vitest";
import { buildPlatformCandidate, platformPreviewWithinScope } from "./platformScope";

const baseline = {
  configuration: { version: 1, domain: { source: "database", value: "maps.example.test" } },
  values: {
    domain: "maps.example.test",
    acmeEmail: "admin@example.test",
    defaultRegion: null,
  },
  sources: {
    domain: "database",
    acmeEmail: "host",
    defaultRegion: "host",
  },
} as const;
const edits = {
  defaultRegion: { source: "database", value: "europe/austria" },
  backupRetentionDays: { source: "database", value: 60 },
} as const;
const candidate = buildPlatformCandidate(baseline.configuration, edits);
const preview = {
  ...baseline,
  configuration: candidate,
  values: { ...baseline.values, defaultRegion: "europe/austria" },
  sources: { ...baseline.sources, defaultRegion: "database" },
  oldOrigin: "https://maps.example.test",
  newOrigin: "https://maps.example.test",
} as AdminPlatformPreview;
it("overlays only deployment edits onto the freshly captured configuration", () => {
  expect(candidate).toEqual({ ...baseline.configuration, defaultRegion: edits.defaultRegion });
  expect(platformPreviewWithinScope(preview, baseline, candidate)).toBe(true);
});
it.each(["configuration", "values", "sources"] as const)(
  "refuses any hidden change in %s",
  (part) => {
    for (const key of ["backupRetentionDays", "releaseSelector"]) {
      const changed = structuredClone(preview);
      Object.assign(changed[part], {
        [key]: part === "configuration" ? { source: "database", value: 60 } : 60,
      });
      expect(platformPreviewWithinScope(changed, baseline, candidate)).toBe(false);
    }
  },
);
it("refuses a release selection", () => {
  const release = { ...preview, release: {} } as AdminPlatformPreview;
  expect(platformPreviewWithinScope(release, baseline, candidate)).toBe(false);
});
it("keeps omitted fields omitted when returning the region to the host", () => {
  expect(buildPlatformCandidate(candidate, { defaultRegion: { source: "host" } })).toEqual({
    ...baseline.configuration,
    defaultRegion: { source: "host" },
  });
});
