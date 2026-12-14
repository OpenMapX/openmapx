import { describe, expect, it } from "vitest";
import { configurationMigrationDocumentSchema } from "../../api/contracts/integration-admin/configuration-migration";
import { adminPlatformPreviewInputSchema } from "../../api/contracts/service-admin/platform";
import {
  platformConfigurationSchema,
  resolvePlatformConfiguration,
} from "../platform-configuration";

const R1 = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";

describe("platform ownership", () => {
  it("keeps legacy host defaults and excludes unrelated credentials", () => {
    expect(resolvePlatformConfiguration({ env: { BETTER_AUTH_SECRET: "never-copy" } })).toEqual({
      values: {
        domain: "localhost",
        acmeEmail: "admin@example.com",
        defaultRegion: null,
        backupRetentionDays: 30,
      },
      sources: {
        domain: "host",
        acmeEmail: "host",
        defaultRegion: "host",
        backupRetentionDays: "host",
      },
      warnings: [],
    });
  });
  it("cannot use a platform preview to choose a channel or deploy a checked release", () => {
    const base = { expectedCurrentRevisionId: null, changes: { version: 1 } };
    expect(adminPlatformPreviewInputSchema.safeParse(base).success).toBe(true);
    for (const change of [
      { changes: { version: 1, releaseSelector: { source: "database", value: "main" } } },
      { release: { releaseId: "release-1", manifestDigest: "a".repeat(64) } },
    ]) {
      expect(adminPlatformPreviewInputSchema.safeParse({ ...base, ...change }).success).toBe(false);
    }
  });
  it("retains explicit adoption, invocation override and return to host", () => {
    const saved = platformConfigurationSchema.parse({
      version: 1,
      domain: { source: "database", value: "maps.example.test" },
      defaultRegion: { source: "database", value: "europe/germany" },
    });
    const env = { DOMAIN: "host.example.test", OPENMAPX_REGION: "europe/france" };
    expect(resolvePlatformConfiguration({ saved, env }).values).toMatchObject({
      domain: "maps.example.test",
      defaultRegion: "europe/germany",
    });
    expect(
      resolvePlatformConfiguration({ saved, env, overrides: { domain: "once.example.test" } }),
    ).toMatchObject({ values: { domain: "once.example.test" }, sources: { domain: "invocation" } });
    expect(
      resolvePlatformConfiguration({ saved: { ...saved, domain: { source: "host" } }, env }).values
        .domain,
    ).toBe("host.example.test");
    expect(
      platformConfigurationSchema.safeParse({
        version: 1,
        domain: { source: "host", value: "stale.test" },
      }).success,
    ).toBe(false);
  });
  it.each([
    ["domain", "https://maps.test"],
    ["domain", "maps.test:443"],
    ["domain", "a..test"],
    ["domain", "-maps.test"],
    ["domain", "map_test"],
    ["acmeEmail", "not-email"],
    ["defaultRegion", "../outside"],
    ["defaultRegion", "https://data.test"],
    ["backupRetentionDays", 0],
    ["backupRetentionDays", 36501],
    ["backupRecipients", "age1"],
    ["backupRecipients", ["age1short"]],
    ["backupRecipients", [`age1zz1${"q".repeat(4090)}`]],
    ["backupRecipients", [R1.toUpperCase()]],
    ["backupRecipients", Array.from({ length: 9 }, () => R1)],
  ])("rejects malformed %s", (key, value) => {
    expect(
      platformConfigurationSchema.safeParse({ version: 1, [key]: { source: "database", value } })
        .success,
    ).toBe(false);
  });
  it("rejects unknown fields and invalid host configuration instead of exporting a secret map", () => {
    expect(
      platformConfigurationSchema.safeParse({
        version: 1,
        redisPassword: { source: "database", value: "secret" },
      }).success,
    ).toBe(false);
    expect(() => resolvePlatformConfiguration({ env: { DOMAIN: "bad/path" } })).toThrow();
  });
  it.each([
    { source: "host" },
    { source: "database", value: [] },
    { source: "database", value: [R1] },
  ])(
    "rejects recipient ownership in saved settings, edits and imports (%j)",
    (backupRecipients) => {
      const platform = { version: 1 as const, backupRecipients };
      expect(platformConfigurationSchema.safeParse(platform).success).toBe(false);
      expect(() => resolvePlatformConfiguration({ saved: platform })).toThrow(/backupRecipients/);
      expect(
        adminPlatformPreviewInputSchema.safeParse({
          expectedCurrentRevisionId: null,
          changes: platform,
        }).success,
      ).toBe(false);
      const document = {
        format: "openmapx-configuration",
        version: 1,
        exportedAt: "2026-12-01T00:00:00.000Z",
        settings: {},
        platform: { version: 1 },
        integrations: [],
        serviceConfigs: [],
        bindings: [],
        installations: [],
        prerequisites: [],
      };
      expect(configurationMigrationDocumentSchema.parse(document)).toEqual(document);
      expect(
        configurationMigrationDocumentSchema.safeParse({ ...document, platform }).success,
      ).toBe(false);
    },
  );
  it.each([R1, "bad-key"])(
    "keeps recipient overrides out of effective values and sources (%s)",
    (key) => {
      const overrides = { backupRetentionDays: 14, backupRecipients: [R1] };
      const resolved = resolvePlatformConfiguration({ env: { BACKUP_RECIPIENTS: key }, overrides });
      expect(resolved.values.backupRetentionDays).toBe(14);
      expect(resolved.values).not.toHaveProperty("backupRecipients");
      expect(resolved.sources).not.toHaveProperty("backupRecipients");
    },
  );
});
