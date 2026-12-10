import { readFileSync } from "node:fs";
import { assertTrustedConfigurationSchema } from "@openmapx/core/services/configuration-schema";
import { validateManifest } from "@openmapx/integration-framework";
import {
  BackupTargetError,
  BackupTargetNotSetUp,
  type BackupTargetProvider,
  type SendingHttpClient,
} from "@openmapx/integration-framework/backup-target";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./index.js";
import {
  CLOCK_SKEW_MESSAGE,
  HTTP_ENDPOINT_MESSAGE,
  LOCKED_BUCKET_MESSAGE,
  MISSING_CREDENTIALS_MESSAGE,
  MISSING_EXPIRY_RULE_MESSAGE,
  MISSING_SETTINGS_MESSAGE,
  VERSIONED_BUCKET_MESSAGE,
} from "./provider.js";
import { SAVE_LOOKUP_TIMEOUT_MS, validateConfig } from "./validate-config.js";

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
  return { ctx, register, http };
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

  it("refuses an invalid setting without echoing a secret", async () => {
    const { ctx, register } = builtInContext({ bucket: "x" });
    const error = await setup(ctx).catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/bucket/);
    expect(String(error)).not.toContain(SECRET);
    expect(register).not.toHaveBeenCalled();
  });
});

describe("backup-target-s3 saved in parts", () => {
  const signal = new AbortController().signal;

  async function expectWaiting(provider: BackupTargetProvider, message: string) {
    const notSetUp = provider.notSetUp?.();
    expect(notSetUp).toBeInstanceOf(BackupTargetNotSetUp);
    expect(notSetUp?.message).toBe(message);
    const refusal = await provider.check(30, signal).catch((caught: unknown) => caught);
    expect(refusal).toBeInstanceOf(BackupTargetNotSetUp);
    expect((refusal as BackupTargetNotSetUp).reason).toBe("not-set-up");
    await expect(provider.check(30, signal)).rejects.toThrow(message);
    await expect(provider.list("instance.", signal)).rejects.toThrow(message);
    await expect(provider.put("b1.omxbackup", new ReadableStream(), 0, signal)).rejects.toThrow(
      message,
    );
    await expect(provider.get("b1.omxbackup.json", signal)).rejects.toThrow(message);
    await expect(provider.delete("b1.omxbackup", signal)).rejects.toThrow(message);
    await expect(provider.abortUpload("b1.omxbackup", "upload", signal)).rejects.toThrow(message);
  }

  it("accepts the settings before the credentials and waits for them", async () => {
    const { ctx, register, http } = builtInContext({
      accessKeyId: undefined,
      secretAccessKey: undefined,
      providerName: "MinIO",
    });
    await setup(ctx);
    expect(register).toHaveBeenCalledTimes(1);
    const provider = register.mock.lastCall?.[0] as BackupTargetProvider;
    expect(provider.label()).toBe("MinIO");
    expect(provider.prefix?.()).toBe("omx/");
    await expectWaiting(provider, MISSING_CREDENTIALS_MESSAGE);
    expect(http.send).not.toHaveBeenCalled();
  });

  it("waits while either credential is missing or blank", async () => {
    for (const missing of [{ accessKeyId: "" }, { secretAccessKey: undefined }]) {
      const { ctx, register } = builtInContext(missing);
      await setup(ctx);
      const provider = register.mock.lastCall?.[0] as BackupTargetProvider;
      await expect(provider.check(30, signal)).rejects.toThrow(MISSING_CREDENTIALS_MESSAGE);
    }
  });

  it("accepts the credentials before the settings and waits for them", async () => {
    const { ctx, register, http } = builtInContext({ endpoint: undefined, bucket: undefined });
    await setup(ctx);
    const provider = register.mock.lastCall?.[0] as BackupTargetProvider;
    expect(provider.label()).toBe("S3");
    await expectWaiting(provider, MISSING_SETTINGS_MESSAGE);
    expect(http.send).not.toHaveBeenCalled();
  });

  it("names no credential in the waiting target's refusals", async () => {
    const { ctx, register } = builtInContext({ bucket: undefined });
    await setup(ctx);
    const provider = register.mock.lastCall?.[0] as BackupTargetProvider;
    const error = await provider.check(30, signal).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackupTargetError);
    expect(String(error)).not.toContain(SECRET);
    expect(String(error)).not.toContain(config.accessKeyId);
  });

  it("still refuses a public http:// endpoint while the credentials are missing", async () => {
    const { ctx, register } = builtInContext({
      endpoint: "http://52.219.170.10",
      accessKeyId: undefined,
      secretAccessKey: undefined,
    });
    await expect(setup(ctx)).rejects.toThrow(/http:\/\//);
    expect(register).not.toHaveBeenCalled();
  });

  it("refuses a public http:// endpoint saved without a bucket", async () => {
    const draft = { endpoint: "http://52.219.170.10", bucket: undefined };
    const { ctx, register } = builtInContext(draft);
    await expect(setup(ctx)).rejects.toThrow(HTTP_ENDPOINT_MESSAGE);
    expect(register).not.toHaveBeenCalled();
    await expect(validateConfig({ endpoint: draft.endpoint })).rejects.toThrow(
      HTTP_ENDPOINT_MESSAGE,
    );
  });

  it.each([
    ["an endpoint with a path", { endpoint: "https://s3.example.com/backups", bucket: "" }, /path/],
    ["a bucket name", { bucket: "x", accessKeyId: undefined }, /bucket/],
    ["a prefix", { prefix: "../up", endpoint: undefined }, /prefix/],
    ["an access key ID", { accessKeyId: "has space", secretAccessKey: undefined }, /accessKeyId/],
  ])("checks %s that is set while another part is missing", async (_name, draft, pattern) => {
    const error = await validateConfig(draft, { ...config, ...draft }).catch(
      (caught: unknown) => caught,
    );
    expect(String(error)).toMatch(pattern);
    expect(String(error)).not.toContain(SECRET);
    const { ctx, register } = builtInContext(draft);
    await expect(setup(ctx)).rejects.toThrow(pattern);
    expect(register).not.toHaveBeenCalled();
  });

  it("accepts a configuration whose only gaps are blank fields", async () => {
    await expect(validateConfig({})).resolves.toBeUndefined();
    await expect(
      validateConfig({ ...config, accessKeyId: undefined, secretAccessKey: "" }),
    ).resolves.toBeUndefined();
    await expect(validateConfig(config)).resolves.toBeUndefined();
  });

  it("checks only the values the save sets, not one set elsewhere", async () => {
    const elsewhere = { ...config, endpoint: "http://52.219.170.10" };
    await expect(validateConfig({ bucket: "backups" }, elsewhere)).resolves.toBeUndefined();
    await expect(validateConfig({ secretAccessKey: SECRET }, elsewhere)).resolves.toBeUndefined();
    await expect(validateConfig({ endpoint: "http://52.219.170.10" }, elsewhere)).rejects.toThrow(
      HTTP_ENDPOINT_MESSAGE,
    );
  });

  describe("the endpoint's address at save time", () => {
    const endpoint = "http://minio.example.net:9000";

    it("refuses a name that resolves to a public address and accepts a private one", async () => {
      await expect(
        validateConfig({ endpoint }, {}, { lookup: async () => ["52.219.170.10"] }),
      ).rejects.toThrow(HTTP_ENDPOINT_MESSAGE);
      await expect(
        validateConfig({ endpoint }, {}, { lookup: async () => ["10.0.0.5"] }),
      ).resolves.toBeUndefined();
    });

    it("leaves the address to setup when the name does not resolve in time", async () => {
      const started = Date.now();
      await expect(
        validateConfig({ endpoint }, {}, { lookup: () => new Promise(() => {}), timeoutMs: 20 }),
      ).resolves.toBeUndefined();
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it("leaves the address to setup when the lookup fails", async () => {
      await expect(
        validateConfig(
          { endpoint },
          {},
          {
            lookup: async () => {
              throw new Error("ENOTFOUND");
            },
          },
        ),
      ).resolves.toBeUndefined();
    });

    it("bounds the default wait to a few seconds", () => {
      expect(SAVE_LOOKUP_TIMEOUT_MS).toBe(3_000);
    });
  });

  it("copies once both parts are saved", async () => {
    const { ctx, register } = builtInContext({});
    await setup(ctx);
    const provider = register.mock.lastCall?.[0] as BackupTargetProvider;
    expect(provider.notSetUp?.() ?? null).toBeNull();
    expect(provider.label()).toBe("S3 (self-hosted storage)");
    const error = await provider.check(0, signal).catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/retention/);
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
      missingSettings: MISSING_SETTINGS_MESSAGE,
      missingCredentials: MISSING_CREDENTIALS_MESSAGE,
    });
    expect(Object.keys(de.check).sort()).toEqual(Object.keys(en.check).sort());
    expect(en.bucketRules).toMatch(/noncurrent versions/);
    expect(de.bucketRules).toMatch(/noncurrent versions/);
  });

  it("passes the trusted configuration schema check", () => {
    expect(() => assertTrustedConfigurationSchema(manifest.configSchema)).not.toThrow();
  });
});
