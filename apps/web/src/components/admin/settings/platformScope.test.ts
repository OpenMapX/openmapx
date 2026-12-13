import type { AdminPlatformPreview } from "@openmapx/core/api-contracts";
import { expect, it } from "vitest";
import { buildPlatformCandidate, platformPreviewWithinScope } from "./platformScope";

const baseline = {
  configuration: { version: 1, domain: { source: "database", value: "maps.example.test" } },
  values: {
    domain: "maps.example.test",
    acmeEmail: "admin@example.test",
    defaultRegion: null,
    backupRetentionDays: 30,
    backupRecipients: [] as string[],
  },
  sources: {
    domain: "database",
    acmeEmail: "host",
    defaultRegion: "host",
    backupRetentionDays: "host",
    backupRecipients: "host",
  },
} as const;
const candidate = buildPlatformCandidate(
  baseline.configuration,
  {
    backupRetentionDays: { source: "database", value: 60 },
    domain: { source: "database", value: "evil.test" },
  },
  "retention",
);
const preview = {
  ...baseline,
  configuration: candidate,
  values: { ...baseline.values, backupRetentionDays: 60 },
  sources: { ...baseline.sources, backupRetentionDays: "database" },
  oldOrigin: "https://maps.example.test",
  newOrigin: "https://maps.example.test",
} as AdminPlatformPreview;
it("overlays only a scope's edited keys onto the freshly captured full configuration", () => {
  expect(candidate).toEqual({
    ...baseline.configuration,
    backupRetentionDays: { source: "database", value: 60 },
  });
  expect(Object.hasOwn(candidate, "defaultRegion")).toBe(false);
  expect(platformPreviewWithinScope(preview, baseline, candidate, "retention")).toBe(true);
});
it.each(["configuration", "values", "sources"] as const)(
  "refuses hidden-field changes in %s",
  (part) => {
    const changed = structuredClone(preview);
    if (part === "configuration") changed.configuration.domain = { source: "host" };
    if (part === "values") changed.values.domain = "other.example.test";
    if (part === "sources") changed.sources.domain = "host";
    expect(platformPreviewWithinScope(changed, baseline, candidate, "retention")).toBe(false);
  },
);
it("lets the retention scope change the backup recipients, and no other scope", () => {
  const recipients = ["age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz"];
  const edits = { backupRecipients: { source: "database", value: recipients } } as const;
  const withRecipients = (scope: "retention" | "deployment") => {
    const next = buildPlatformCandidate(baseline.configuration, edits, scope);
    return platformPreviewWithinScope(
      {
        ...preview,
        configuration: { ...next, backupRecipients: edits.backupRecipients },
        values: { ...baseline.values, backupRecipients: recipients },
        sources: { ...baseline.sources, backupRecipients: "database" },
      } as AdminPlatformPreview,
      baseline,
      next,
      scope,
    );
  };
  expect(withRecipients("retention")).toBe(true);
  expect(withRecipients("deployment")).toBe(false);
});
it("refuses an unrelated origin change in retention", () => {
  expect(
    platformPreviewWithinScope(
      { ...preview, newOrigin: "https://other.test" },
      baseline,
      candidate,
      "retention",
    ),
  ).toBe(false);
});
it.each(["deployment", "retention"] as const)("refuses a release selection in %s", (scope) => {
  const unchanged = { ...preview, ...baseline } as AdminPlatformPreview;
  const same = baseline.configuration;
  expect(platformPreviewWithinScope(unchanged, baseline, same, scope)).toBe(true);
  const release = { ...unchanged, release: {} } as AdminPlatformPreview;
  expect(platformPreviewWithinScope(release, baseline, same, scope)).toBe(false);
});
it.each(["configuration", "values", "sources"] as const)(
  "refuses a field the preview adds to %s outside the scope",
  (part) => {
    const extra = structuredClone(preview);
    Object.assign(extra[part], {
      releaseSelector: part === "configuration" ? { source: "database", value: "main" } : "main",
    });
    expect(platformPreviewWithinScope(extra, baseline, candidate, "retention")).toBe(false);
  },
);
it("keeps omitted fields omitted and supports explicitly returning only retention to the host", () => {
  expect(
    buildPlatformCandidate(
      { ...candidate, defaultRegion: { source: "database", value: "europe/germany" } },
      { backupRetentionDays: { source: "host" } },
      "retention",
    ),
  ).toEqual({
    ...baseline.configuration,
    defaultRegion: { source: "database", value: "europe/germany" },
    backupRetentionDays: { source: "host" },
  });
});
