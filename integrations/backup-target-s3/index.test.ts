import { readFileSync } from "node:fs";
import { assertTrustedConfigurationSchema } from "@openmapx/core/services/configuration-schema";
import { validateManifest } from "@openmapx/integration-framework";
import type {
  BackupTargetProvider,
  SendingHttpClient,
} from "@openmapx/integration-framework/backup-target";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./index.js";
import {
  CLOCK_SKEW_MESSAGE,
  LOCKED_BUCKET_MESSAGE,
  MISSING_EXPIRY_RULE_MESSAGE,
  VERSIONED_BUCKET_MESSAGE,
} from "./provider.js";

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const config = {
  endpoint: "http://10.0.0.5:9000",
  bucket: "backups",
  prefix: "omx",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: SECRET,
};

function builtInContext(overrides: Record<string, unknown>) {
  const register = vi.fn<(provider: BackupTargetProvider) => void>();
  const http = { send: vi.fn() } as unknown as SendingHttpClient;
  const ctx = {
    ...createMockIntegrationContext({ config: { ...config, ...overrides } }),
    backupTargets: { http, register },
  };
  return { ctx, register };
}

describe("backup-target-s3 setup", () => {
  it("registers one provider through the host's registrar", async () => {
    const { ctx, register } = builtInContext({});
    await setup(ctx);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.lastCall?.[0].label()).toBe("S3 (self-hosted storage)");
  });

  it("refuses to register without the built-in registrar", async () => {
    const ctx = createMockIntegrationContext({ config });
    await expect(setup(ctx)).rejects.toThrow(/built-in/);
  });

  it("refuses an http:// endpoint on a public address", async () => {
    const { ctx, register } = builtInContext({ endpoint: "http://52.219.170.10" });
    await expect(setup(ctx)).rejects.toThrow(/http:\/\//);
    expect(register).not.toHaveBeenCalled();
  });

  it("refuses incomplete settings without echoing a secret", async () => {
    const { ctx, register } = builtInContext({ bucket: undefined });
    const error = await setup(ctx).catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/bucket/);
    expect(String(error)).not.toContain(SECRET);
    expect(register).not.toHaveBeenCalled();
  });
});

describe("backup-target-s3 manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));

  it("is a valid built-in manifest, disabled by default", () => {
    expect(validateManifest(manifest, { firstParty: true })).toEqual({ valid: true, errors: [] });
    expect(manifest.id).toBe("backup-target-s3");
    expect(manifest.configSchema.properties.enabled.default).toBe(false);
  });

  it("keeps its configuration keys and marks both credentials secret", () => {
    const properties = manifest.configSchema.properties;
    expect(Object.keys(properties).sort()).toEqual(
      [
        "accessKeyId",
        "bucket",
        "enabled",
        "endpoint",
        "pathStyle",
        "prefix",
        "providerName",
        "region",
        "secretAccessKey",
      ].sort(),
    );
    expect(properties.accessKeyId["x-openmapx-secret"]).toBe(true);
    expect(properties.secretAccessKey["x-openmapx-secret"]).toBe(true);
    expect(properties.region.default).toBe("us-east-1");
    expect(properties.pathStyle.default).toBe(false);
    // The trusted configuration schema has no quantifier braces; the code
    // enforces the same grammar, ^[A-Za-z0-9._/-]{0,200}$.
    expect(properties.prefix).toMatchObject({ pattern: "^[A-Za-z0-9._/-]*$", maxLength: 200 });
  });

  it("localizes the check messages the provider throws", () => {
    const read = (locale: string) =>
      JSON.parse(readFileSync(new URL(`./strings/${locale}.json`, import.meta.url), "utf8"));
    const en = read("en").targetPage;
    const de = read("de").targetPage;
    expect(en.check).toEqual({
      lockedBucket: LOCKED_BUCKET_MESSAGE,
      versionedBucket: VERSIONED_BUCKET_MESSAGE,
      missingExpiryRule: MISSING_EXPIRY_RULE_MESSAGE,
      clockSkew: CLOCK_SKEW_MESSAGE,
    });
    expect(Object.keys(de.check).sort()).toEqual(Object.keys(en.check).sort());
    expect(en.bucketRules).toMatch(/noncurrent versions/);
    expect(de.bucketRules).toMatch(/noncurrent versions/);
  });

  it("passes the trusted configuration schema check", () => {
    expect(() => assertTrustedConfigurationSchema(manifest.configSchema)).not.toThrow();
  });
});
