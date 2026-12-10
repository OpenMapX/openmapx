import { mkdtempSync, rmSync } from "node:fs";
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
      serviceRows: [],
      integrationRows: [{ integrationId: "oc", config: { region: "db-region" } }] as never,
      serviceSecretRows: [],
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
        serviceRows: [],
        integrationRows: [{ integrationId: "oc", config }] as never,
        serviceSecretRows: [],
        integrationSecretRows: [],
        extensionSettingRows: [],
      });
      return withAdministrativeConfigurationReadScope(read, () =>
        resolveIntegrationConfigWithSourcesStrict(offByDefault, directory, read),
      );
    };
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
