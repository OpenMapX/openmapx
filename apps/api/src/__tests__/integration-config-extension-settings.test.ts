import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrationManifest } from "@openmapx/integration-framework";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtensionSettingRow } from "../db/schema";

const databaseConfig = { region: "db-region", relayToken: "db-ignored" };
vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ config: databaseConfig }] }) }),
    }),
  },
}));
vi.mock("../integration-files", () => ({ readIntegrationFile: () => null }));

const settingRows: { current: ExtensionSettingRow[] } = { current: [] };
vi.mock("../services/extension-settings", async (original) => ({
  ...(await original<typeof import("../services/extension-settings")>()),
  listExtensionSettingRows: async () => settingRows.current,
}));
vi.mock("../services/secrets", async (original) => ({
  ...(await original<typeof import("../services/secrets")>()),
  resolveVaultSecrets: async () => ({ relayToken: "vault-token", apiKey: "vault-key" }),
}));

const { resolveConfigWithSources, resolveIntegrationConfigWithSourcesStrict } = await import(
  "../integration-config"
);
const { encrypt, secretAad } = await import("../services/secrets");
const { openAdministrativeConfigurationRead, withAdministrativeConfigurationReadScope } =
  await import("../services/administrative-configuration-context");

const secretField = { type: "string", "x-openmapx-secret": true };
const manifest = {
  id: "oc",
  name: "OpenConditions",
  version: "1.0.0",
  configSchema: {
    type: "object",
    properties: {
      region: { type: "string", enum: ["db-region", "eu", "us"] },
      relayToken: secretField,
      apiKey: secretField,
    },
  },
} as unknown as IntegrationManifest;

function settingRow(
  key: string,
  targetKey: string,
  value: string,
  secret: boolean,
): ExtensionSettingRow {
  const sealed = secret ? encrypt(value, secretAad.extensionSetting("demo-ext", key)) : null;
  return {
    extensionId: "demo-ext",
    key,
    value: sealed ? null : value,
    ciphertext: sealed?.ciphertext ?? null,
    iv: sealed?.iv ?? null,
    tag: sealed?.tag ?? null,
    keyVersion: sealed?.keyVersion ?? null,
    targets: [{ component: "integration:oc", key: targetKey }],
    generated: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

let directory: string;
let rows: ExtensionSettingRow[];
beforeAll(() => {
  vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
  vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 7).toString("base64url"));
  directory = mkdtempSync(join(tmpdir(), "integration-config-"));
  rows = [
    settingRow("region", "region", "eu", false),
    settingRow("relayToken", "relayToken", "managed-token", true),
    settingRow("removed", "removedKey", "dropped", false),
    settingRow("removedSecret", "removedSecret", "dropped-secret", true),
  ];
});
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const expected = {
  region: { value: "eu", source: "extension" },
  relayToken: { value: "managed-token", source: "extension" },
  apiKey: { value: "vault-key", source: "vault" },
};

it("does not restore the hosted Transitous default when a settings layer cannot be read", async () => {
  const { db } = await import("../db");
  const motis = {
    ...manifest,
    id: "transit-motis",
    configSchema: {
      properties: {
        hostedRuntimeFallback: { type: "boolean", default: true },
      },
    },
  };
  expect((await resolveConfigWithSources(motis, directory)).hostedRuntimeFallback?.value).toBe(
    true,
  );
  const unreadable = join(directory, "config.json");
  mkdirSync(unreadable);
  try {
    expect(
      (await resolveConfigWithSources(motis, directory)).hostedRuntimeFallback?.value,
    ).not.toBe(true);
  } finally {
    rmSync(unreadable, { recursive: true });
  }
  const failed = vi.spyOn(db, "select").mockImplementation(() => {
    throw new Error("unavailable");
  });
  try {
    expect(
      (await resolveConfigWithSources(motis, directory)).hostedRuntimeFallback?.value,
    ).not.toBe(true);
    vi.stubEnv("INTEGRATION_TRANSIT_MOTIS_HOSTED_RUNTIME_FALLBACK", "true");
    expect((await resolveConfigWithSources(motis, directory)).hostedRuntimeFallback?.value).toBe(
      true,
    );
  } finally {
    failed.mockRestore();
    delete process.env.INTEGRATION_TRANSIT_MOTIS_HOSTED_RUNTIME_FALLBACK;
  }
});

describe("extension settings reaching an integration", () => {
  it("overlays managed values above saved ones and managed secrets above the vault at cold start", async () => {
    settingRows.current = rows;
    const resolved = await resolveConfigWithSources(manifest, directory);
    expect(resolved).toMatchObject(expected);
    expect(resolved).not.toHaveProperty("removedKey");
    expect(resolved).not.toHaveProperty("removedSecret");
  });

  it("overlays them the same way for an administrative read, leaving undeclared keys out", async () => {
    const read = openAdministrativeConfigurationRead({
      services: [],
      integrations: [],
      env: {},
      integrationRows: [{ integrationId: "oc", config: { region: "db-region" } }] as never,
      integrationSecretRows: [
        {
          integrationId: "oc",
          key: "relayToken",
          ...encrypt("vault-token", secretAad.integrationSecret("oc", "relayToken")),
        },
        {
          integrationId: "oc",
          key: "apiKey",
          ...encrypt("vault-key", secretAad.integrationSecret("oc", "apiKey")),
        },
      ] as never,
      extensionSettingRows: rows,
    });
    const resolved = await withAdministrativeConfigurationReadScope(read, () =>
      resolveIntegrationConfigWithSourcesStrict(manifest, directory, read),
    );
    expect(resolved).toEqual(expected);
  });

  it("can prepare an apply after rolling back past new integration keys", async () => {
    const { appLogger } = await import("../services/app-logger");
    const { buildConfigurationInput } = await import("../services/configuration-input");
    const { trustedConfigurationPayloadSchema } = await import("@openmapx/core/ops");
    const { services } = await import("@openmapx/core/server");
    const configSchema = {
      type: "object",
      properties: { PORT: { type: "string" }, TOKEN: secretField },
    };
    const warn = vi.spyOn(appLogger, "add").mockImplementation(() => {});
    const read = openAdministrativeConfigurationRead({
      services: [
        {
          manifest: { id: "data-manager", container: {}, configSchema },
          isBuiltIn: true,
          directory,
          enabled: false,
        },
        {
          manifest: {
            id: "demo",
            container: {},
            requests: { database: { roles: [{ name: "demo_writer" }] } },
          },
          extension: { id: "demo", approvedGrants: ["database-role:demo_writer"] },
          isBuiltIn: false,
          directory,
          enabled: false,
        },
      ] as never,
      integrations: [{ id: "oc", manifest, directory }] as never,
      env: {},
      extensionSettingRows: [
        {
          ...settingRow("port", "PORT", "80", false),
          targets: [{ component: "service:data-manager", key: "PORT" }],
        },
        {
          ...settingRow("token", "TOKEN", "private", true),
          targets: [{ component: "service:data-manager", key: "TOKEN" }],
        },
      ],
      integrationRows: [
        { integrationId: "oc", config: { region: "db-region", newer: "private" } },
        { integrationId: "missing", config: { region: "private" } },
      ] as never,
      integrationSecretRows: [
        {
          integrationId: "gone",
          key: "apiKey",
          ...encrypt("private", secretAad.integrationSecret("gone", "apiKey")),
        },
      ] as never,
    });
    try {
      await withAdministrativeConfigurationReadScope(read, async () => {
        const payload = trustedConfigurationPayloadSchema.parse(
          await buildConfigurationInput(read),
        );
        expect(payload.serviceSecrets).toContainEqual({
          serviceId: "demo",
          values: {},
        });
        const { resolved } = services.renderConfiguration({
          infraDir: directory,
          services: read.services,
          input: { ...payload, selectedRoots: [] },
          env: {},
        });
        expect(resolved.serviceConfigs.get("data-manager")).toEqual({ PORT: "80" });
        expect(resolved.serviceSecrets.get("data-manager")).toEqual({
          TOKEN: "private",
        });
        expect(payload).not.toHaveProperty("integrationConfigs");
        expect(JSON.stringify(payload)).not.toContain("db-region");
        const resolvedIntegration = await resolveIntegrationConfigWithSourcesStrict(
          manifest,
          directory,
          read,
        );
        expect(resolvedIntegration.region?.value).toBe("db-region");
        expect(resolvedIntegration).not.toHaveProperty("newer");
        await buildConfigurationInput(read);
      });
      expect(warn).toHaveBeenCalledTimes(3);
      const logs = JSON.stringify(warn.mock.calls);
      for (const name of ["missing", "gone", "newer"]) expect(logs).toContain(name);
      expect(logs).not.toContain("private");
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses duplicate or malformed rows even for missing components", async () => {
    const { buildConfigurationInput } = await import("../services/configuration-input");
    const row = { integrationId: "gone", config: {} };
    const secret = {
      integrationId: "gone",
      key: "TOKEN",
      ...encrypt("private", secretAad.integrationSecret("gone", "TOKEN")),
    };
    for (const invalid of [
      { integrationRows: [row, row] },
      { integrationRows: [{ ...row, config: [] }] },
      { integrationSecretRows: [secret, secret] },
      { integrationSecretRows: [{ ...secret, tag: "" }] },
    ]) {
      const read = openAdministrativeConfigurationRead({
        services: [],
        integrations: [],
        env: {},
        integrationRows: [],
        integrationSecretRows: [],
        ...invalid,
      } as never);
      await expect(
        withAdministrativeConfigurationReadScope(read, () => buildConfigurationInput(read)),
      ).rejects.toThrow("Configuration acquisition unavailable");
    }
  });

  it("keeps an integration that is off by default off for an administrative read", async () => {
    const offByDefault = {
      ...manifest,
      configSchema: {
        type: "object",
        properties: {
          ...(manifest.configSchema?.properties as Record<string, unknown>),
          enabled: { type: "boolean", default: false },
        },
      },
    } as unknown as IntegrationManifest;
    const readWith = (config: Record<string, unknown>) => {
      const read = openAdministrativeConfigurationRead({
        services: [],
        integrations: [],
        env: {},
        integrationRows: [{ integrationId: "oc", config }] as never,
        integrationSecretRows: [],
        extensionSettingRows: [],
      });
      return withAdministrativeConfigurationReadScope(read, () =>
        resolveIntegrationConfigWithSourcesStrict(offByDefault, directory, read),
      );
    };
    await expect(readWith({ enabled: "yes" })).rejects.toThrow();
    expect((await readWith({ region: "eu" })).enabled).toEqual({
      value: false,
      source: "default",
    });
    expect((await readWith({ enabled: true })).enabled).toEqual({
      value: true,
      source: "database",
    });
  });

  it("leaves out a managed value the field no longer accepts", async () => {
    settingRows.current = [settingRow("region", "region", "mars", false)];
    expect((await resolveConfigWithSources(manifest, directory)).region).toEqual({
      value: "db-region",
      source: "database",
    });
  });
});
