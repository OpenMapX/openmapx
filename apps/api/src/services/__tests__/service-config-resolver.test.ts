import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resolveAllServiceConfigs,
  resolveEffectiveServiceConfig,
  resolveServiceConfigWithSources,
} from "../service-config-resolver";

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("SERVICE_TEST_")) vi.stubEnv(key, undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveServiceConfigWithSources", () => {
  const schema = {
    properties: {
      MEMORY_LIMIT: { type: "string", default: "1g" },
      workers: { type: "number", default: 4 },
      no_default: { type: "string" },
    },
  };

  it("returns defaults when no env override is set", async () => {
    const r = await resolveServiceConfigWithSources({ id: "test", configSchema: schema });
    expect(r.MEMORY_LIMIT).toEqual({ value: "1g", source: "default" });
    expect(r.workers).toEqual({ value: 4, source: "default" });
    // no_default has no default and no override — omitted.
    expect(r.no_default).toBeUndefined();
  });

  it("env vars override defaults", async () => {
    vi.stubEnv("SERVICE_TEST_MEMORY_LIMIT", "8g");
    const r = await resolveServiceConfigWithSources({ id: "test", configSchema: schema });
    expect(r.MEMORY_LIMIT).toEqual({ value: "8g", source: "env" });
  });

  it("returns effective values without source metadata for readiness consumers", async () => {
    vi.stubEnv("SERVICE_TEST_MEMORY_LIMIT", "8g");

    await expect(
      resolveEffectiveServiceConfig({ id: "test", configSchema: schema }),
    ).resolves.toEqual({ MEMORY_LIMIT: "8g", workers: 4 });
  });

  it("returns {} for a service with no configSchema", async () => {
    const r = await resolveServiceConfigWithSources({ id: "test" });
    expect(r).toEqual({});
  });
});

describe("resolveAllServiceConfigs", () => {
  const schema = {
    properties: {
      MEMORY_LIMIT: { type: "string", default: "1g" },
      workers: { type: "number", default: 4 },
    },
  };

  it("reports env-sourced keys out of band and never puts their value in the render values", async () => {
    vi.stubEnv("SERVICE_TEST_MEMORY_LIMIT", "secret-ish-8g");
    const { values, envKeys } = await resolveAllServiceConfigs([
      { id: "test", configSchema: schema },
    ]);
    expect(values.get("test")).toEqual({});
    expect(envKeys.get("test")).toEqual(["MEMORY_LIMIT"]);
    expect(JSON.stringify([...values])).not.toContain("secret-ish-8g");
  });

  it("carries an env-sourced proxy host's value, so the render routes the host the env names", async () => {
    vi.stubEnv("SERVICE_TEST_APPLICATION_HOSTS", "maps.example.org");
    const manifest = {
      id: "test",
      configSchema: {
        properties: {
          APPLICATION_HOSTS: { type: "string", default: "localhost" },
          workers: { type: "number", default: 4 },
        },
      },
      exposure: {
        proxy: {
          enabled: true,
          host: { default: "timeline.{domain}", configKey: "APPLICATION_HOSTS" },
        },
      },
    };
    const { values, envKeys } = await resolveAllServiceConfigs([
      {
        id: manifest.id,
        configSchema: manifest.configSchema,
        proxyHostConfigKey: manifest.exposure.proxy.host.configKey,
      },
    ]);
    expect(values.get("test")).toEqual({ APPLICATION_HOSTS: "maps.example.org" });
    expect(envKeys.get("test") ?? []).toEqual([]);
    expect(
      coreServices.resolveProxyHost(manifest as never, {
        domain: "example.com",
        resolvedServiceConfigs: values,
        serviceConfigEnvKeys: envKeys,
      }),
    ).toBe("maps.example.org");
  });

  it("leaves defaults to the renderer, which adds the defaults of the manifest it renders", async () => {
    const { values, envKeys } = await resolveAllServiceConfigs([
      { id: "test", configSchema: schema },
    ]);
    expect(values.get("test")).toEqual({});
    expect(envKeys.get("test") ?? []).toEqual([]);
  });
});

describe("typed render settings and host ownership", () => {
  it("materializes public numeric resources while retaining legacy host expressions", async () => {
    vi.stubEnv("SERVICE_TEST_OPENMAPX_MEMORY_MIB", "4096");
    const input = {
      id: "test",
      isBuiltIn: true,
      configSchema: {
        properties: { OPENMAPX_MEMORY_MIB: { type: "integer", minimum: 16, maximum: 1048576 } },
      },
      containerMemory: "${LOCAL_AI_MEMORY:-8g}",
    };
    const resolved = await resolveAllServiceConfigs([input]);
    expect(resolved.values.get("test")).toEqual({ OPENMAPX_MEMORY_MIB: 4096 });
    expect(resolved.envKeys.has("test")).toBe(false);
    vi.stubEnv("SERVICE_TEST_OPENMAPX_MEMORY_MIB", undefined);
    vi.stubEnv("SERVICE_TEST_HOST_MEMORY", "16g");
    const legacy = await resolveAllServiceConfigs([
      { ...input, containerMemory: "${SERVICE_TEST_HOST_MEMORY:-8g}" },
    ]);
    expect(legacy.values.get("test")).toEqual({});
    expect(legacy.envKeys.has("test")).toBe(false);
  });
  it("locks direct host knobs and retains their actual manifest interpolation", async () => {
    vi.stubEnv("SERVICE_TEST_ORIGINAL_THREADS", "8");
    const input = {
      id: "test",
      isBuiltIn: true,
      configSchema: { properties: { THREADS: { type: "integer" } } },
      containerEnv: { THREADS: "${SERVICE_TEST_ORIGINAL_THREADS:-2}" },
    };
    expect(await resolveServiceConfigWithSources(input)).toMatchObject({
      THREADS: { value: "8", source: "env", manifestExpression: true },
    });
    expect((await resolveAllServiceConfigs([input])).values.get("test")).toEqual({});
  });
});
