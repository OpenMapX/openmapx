import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  platformConfigurationSchema,
  resolvePlatformConfiguration,
} from "../platform-configuration";

const R1 = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
const R2 = "age14g25eupeta6p0dk329dnvv9r0ayez2w78w49czy6w52vk2t2juzse76ye9";

describe("platform ownership", () => {
  it("keeps legacy host defaults and excludes unrelated credentials", () => {
    expect(resolvePlatformConfiguration({ env: { BETTER_AUTH_SECRET: "never-copy" } })).toEqual({
      values: {
        domain: "localhost",
        acmeEmail: "admin@example.com",
        releaseSelector: "stable",
        defaultRegion: null,
        backupRetentionDays: 30,
        backupRecipients: [],
      },
      sources: {
        domain: "host",
        acmeEmail: "host",
        releaseSelector: "host",
        defaultRegion: "host",
        backupRetentionDays: "host",
        backupRecipients: "host",
      },
      warnings: [],
    });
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
    ["releaseSelector", "latest"],
    ["defaultRegion", "../outside"],
    ["defaultRegion", "https://data.test"],
    ["backupRetentionDays", 0],
    ["backupRetentionDays", 36501],
    ["backupRecipients", "age1"],
    ["backupRecipients", ["age1short"]],
    ["backupRecipients", [`age1pq1${"q".repeat(58)}`]],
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
  it("reads backup recipients from the host variable unless they are adopted", () => {
    expect(
      resolvePlatformConfiguration({ env: { BACKUP_RECIPIENTS: `${R1}, ${R2}` } }).values
        .backupRecipients,
    ).toEqual([R1, R2]);
    const adopted = resolvePlatformConfiguration({
      saved: { version: 1, backupRecipients: { source: "database", value: [R2] } },
      env: { BACKUP_RECIPIENTS: R1 },
    });
    expect(adopted.values.backupRecipients).toEqual([R2]);
    expect(adopted.sources.backupRecipients).toBe("database");
    expect(
      resolvePlatformConfiguration({
        saved: { version: 1, backupRecipients: { source: "database", value: [] } },
        env: { BACKUP_RECIPIENTS: R1 },
      }).values.backupRecipients,
    ).toEqual([]);
  });
  it("accepts eight post-quantum hybrid recipients and refuses a mixed list", () => {
    const hybrid = readFileSync(
      join(import.meta.dirname, "fixtures", "portable", "fixture-identity-pq.txt"),
      "utf8",
    ).match(/^# public key: (age1pq1\S+)$/m)?.[1] as string;
    const eight = Array.from({ length: 8 }, () => hybrid);
    expect(
      resolvePlatformConfiguration({ env: { BACKUP_RECIPIENTS: eight.join(",") } }).values
        .backupRecipients,
    ).toEqual(eight);
    expect(
      platformConfigurationSchema.safeParse({
        version: 1,
        backupRecipients: { source: "database", value: eight },
      }).success,
    ).toBe(true);
    expect(
      platformConfigurationSchema.safeParse({
        version: 1,
        backupRecipients: { source: "database", value: [hybrid, R1] },
      }).success,
    ).toBe(false);
    expect(() =>
      resolvePlatformConfiguration({ env: { BACKUP_RECIPIENTS: `${R1},${hybrid}` } }),
    ).toThrow(/BACKUP_RECIPIENTS: Backup recipients mix post-quantum/);
  });
  it("refuses a bad host recipient list by naming the variable, and ignores it once adopted", () => {
    const bad = `${R1},ssh-ed25519 AAAA`;
    expect(() => resolvePlatformConfiguration({ env: { BACKUP_RECIPIENTS: bad } })).toThrow(
      /BACKUP_RECIPIENTS/,
    );
    expect(() => resolvePlatformConfiguration({ env: { BACKUP_RECIPIENTS: bad } })).not.toThrow(
      /ssh-ed25519/,
    );
    expect(
      resolvePlatformConfiguration({
        saved: { version: 1, backupRecipients: { source: "database", value: [R1] } },
        env: { BACKUP_RECIPIENTS: bad },
      }).values.backupRecipients,
    ).toEqual([R1]);
  });
});
