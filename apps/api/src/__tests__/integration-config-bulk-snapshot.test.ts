import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrationManifest } from "@openmapx/integration-framework";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionSettingRow } from "../db/schema";
import type { DiscoveredManifest } from "../integration-host-discovery";
import { processLogger } from "../process-logger";

const tables = vi.hoisted(() => ({
  integrationConfig: {
    __table: "integration_config",
    integrationId: "integration_id",
    config: "config",
  },
  extensionSetting: {
    __table: "extension_setting",
    extensionId: "extension_id",
    key: "key",
    ciphertext: "ciphertext",
  },
  installedExtension: {
    __table: "installed_extension",
    id: "id",
    manifest: "manifest",
  },
  integrationSecret: {
    __table: "integration_secret",
    integrationId: "integration_id",
    key: "key",
  },
}));

type TableName =
  "integration_config" | "extension_setting" | "installed_extension" | "integration_secret";

const mockDbState = vi.hoisted(() => ({
  integrationConfigRows: [] as Array<{ integrationId: string; config: Record<string, unknown> }>,
  extensionSettingRows: [] as ExtensionSettingRow[],
  installedExtensionRows: [] as Array<{ id: string; manifest: Record<string, unknown> }>,
  integrationSecretRows: [] as Array<{
    integrationId: string;
    key: string;
    ciphertext: string;
    iv: string;
    tag: string;
    keyVersion: number;
    createdAt: Date;
    updatedAt: Date;
    updatedByUserId: string | null;
    ownerExtensionId: string | null;
  }>,
  failTables: new Set<TableName>(),
  queryCounts: new Map<TableName, number>(),
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (_column: unknown, value: unknown) => ({ __eqValue: value }),
}));

function extractEqValue(clause: unknown): string | null {
  if (clause && typeof clause === "object" && "__eqValue" in clause) {
    const value = (clause as { __eqValue: unknown }).__eqValue;
    return typeof value === "string" ? value : null;
  }
  return null;
}

vi.mock("../db/schema", () => tables);

vi.mock("../db", () => ({
  db: {
    select: () => ({
      from: (table: { __table?: TableName }) => {
        const name = table.__table;
        let filterValue: string | null = null;
        let maxRows: number | null = null;

        const execute = async (): Promise<unknown[]> => {
          if (name) {
            mockDbState.queryCounts.set(name, (mockDbState.queryCounts.get(name) ?? 0) + 1);
            if (mockDbState.failTables.has(name)) {
              throw new Error(`simulated DB failure on ${name}`);
            }
          }
          let rows: unknown[];
          switch (name) {
            case "integration_config":
              rows = filterValue
                ? mockDbState.integrationConfigRows.filter((r) => r.integrationId === filterValue)
                : mockDbState.integrationConfigRows;
              break;
            case "extension_setting":
              rows = mockDbState.extensionSettingRows;
              break;
            case "installed_extension":
              rows = mockDbState.installedExtensionRows;
              break;
            case "integration_secret":
              rows = filterValue
                ? mockDbState.integrationSecretRows.filter((r) => r.integrationId === filterValue)
                : mockDbState.integrationSecretRows;
              break;
            default:
              rows = [];
          }
          return maxRows !== null ? rows.slice(0, maxRows) : rows;
        };

        const builder = {
          where: (clause?: unknown) => {
            filterValue = extractEqValue(clause);
            return builder;
          },
          limit: (n: number) => {
            maxRows = n;
            return builder;
          },
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are thenables.
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            execute().then(onFulfilled, onRejected),
        };
        return builder;
      },
    }),
  },
}));

vi.mock("../integration-files", () => ({
  readIntegrationFile: (directory: string, filename: string) => {
    if (filename !== "config.json") return null;
    return configJsonByDir.get(directory) ?? null;
  },
}));

const configJsonByDir = new Map<string, Buffer>();

const { loadGenerationConfigSnapshot, resolveConfigWithSources } = await import(
  "../integration-config"
);
const { prepareGenerationConfig } = await import("../integration-host-gates");
const { encrypt, secretAad } = await import("../services/secrets");

const TEST_SECRETS_KEY = Buffer.alloc(32, 9).toString("base64url");

function flipByte(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  return buf.toString("base64");
}

function discoveredAt(list: readonly DiscoveredManifest[], index: number): DiscoveredManifest {
  const item = list[index];
  if (!item) throw new Error(`Missing discovered fixture at index ${index}`);
  return item;
}

function makeManifest(id: string, extraProps: Record<string, unknown> = {}): IntegrationManifest {
  return {
    id,
    name: `Integration ${id}`,
    version: "1.0.0",
    author: "Test",
    license: "MIT",
    domains: ["knowledge"],
    quality: "built-in",
    configSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        region: { type: "string", default: "default-region" },
        apiUrl: { type: "string", default: "https://default.example" },
        apiKey: { type: "string", "x-openmapx-secret": true },
        vaultToken: { type: "string", "x-openmapx-secret": true },
        corruptedToken: { type: "string", "x-openmapx-secret": true },
        ...extraProps,
      },
    },
  } as unknown as IntegrationManifest;
}

function makeExtSetting(
  extensionId: string,
  integrationId: string,
  key: string,
  value: string,
  secret: boolean,
): ExtensionSettingRow {
  const sealed = secret ? encrypt(value, secretAad.extensionSetting(extensionId, key)) : null;
  return {
    extensionId,
    key,
    value: sealed ? null : value,
    ciphertext: sealed?.ciphertext ?? null,
    iv: sealed?.iv ?? null,
    tag: sealed?.tag ?? null,
    keyVersion: sealed?.keyVersion ?? null,
    targets: [{ component: `integration:${integrationId}`, key }],
    generated: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "integration-config-bulk-"));
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
  vi.stubEnv("OPENMAPX_SECRETS_KEY", TEST_SECRETS_KEY);
  vi.stubEnv("TRANSITOUS_CONTACT", "ops@example.org");
  vi.stubEnv("MOTIS_OPERATIONS_PROFILE", "regional-assisted");
  mockDbState.integrationConfigRows = [];
  mockDbState.extensionSettingRows = [];
  mockDbState.installedExtensionRows = [];
  mockDbState.integrationSecretRows = [];
  mockDbState.failTables.clear();
  mockDbState.queryCounts.clear();
  configJsonByDir.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function buildFixtureSet(count: number) {
  const manifests: IntegrationManifest[] = [
    makeManifest("transit-motis", {
      hostedPrimary: { type: "boolean", default: true },
    }),
  ];
  for (let i = 1; i <= count; i++) {
    manifests.push(makeManifest(`svc-${i}`));
  }

  const discovered: DiscoveredManifest[] = manifests.map((manifest) => {
    const dir = join(tempDir, manifest.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    return {
      manifest: manifest as unknown as Record<string, unknown>,
      directory: dir,
      isBuiltIn: true,
    };
  });

  mockDbState.integrationConfigRows = [
    { integrationId: "transit-motis", config: { hostedPrimary: true } },
    { integrationId: "svc-1", config: { region: "eu", apiUrl: "https://db-svc1.example" } },
    { integrationId: "svc-2", config: { region: "us" } },
  ];

  mockDbState.installedExtensionRows = [
    {
      id: "ext-alpha",
      manifest: {
        id: "ext-alpha",
        name: "Alpha",
        version: "1.0.0",
        description: "Test extension",
        platform: "^1.0.0",
        integrations: [{ id: "svc-1", path: "integrations/svc-1" }],
        config: [
          {
            key: "apiUrl",
            label: "API URL",
            targets: [{ component: "integration:svc-1", key: "apiUrl" }],
          },
          {
            key: "apiKey",
            label: "API Key",
            secret: true,
            targets: [{ component: "integration:svc-1", key: "apiKey" }],
          },
        ],
      },
    },
  ];

  mockDbState.extensionSettingRows = [
    makeExtSetting("ext-alpha", "svc-1", "apiUrl", "https://ext-svc1.example", false),
    makeExtSetting("ext-alpha", "svc-1", "apiKey", "ext-secret-svc1", true),
  ];

  const vaultSvc1ApiKey = encrypt(
    "vault-overridden",
    secretAad.integrationSecret("svc-1", "apiKey"),
  );
  const vaultSvc1Token = encrypt(
    "vault-token-1",
    secretAad.integrationSecret("svc-1", "vaultToken"),
  );
  const vaultSvc2Token = encrypt(
    "vault-token-2",
    secretAad.integrationSecret("svc-2", "vaultToken"),
  );

  mockDbState.integrationSecretRows = [
    {
      integrationId: "svc-1",
      key: "apiKey",
      ...vaultSvc1ApiKey,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      updatedByUserId: null,
      ownerExtensionId: null,
    },
    {
      integrationId: "svc-1",
      key: "vaultToken",
      ...vaultSvc1Token,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      updatedByUserId: null,
      ownerExtensionId: null,
    },
    {
      integrationId: "svc-2",
      key: "vaultToken",
      ...vaultSvc2Token,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      updatedByUserId: null,
      ownerExtensionId: null,
    },
  ];

  configJsonByDir.set(
    join(tempDir, "svc-2"),
    Buffer.from(JSON.stringify({ apiUrl: "https://file-svc2.example" })),
  );
  vi.stubEnv("INTEGRATION_SVC_3_REGION", "env-region");

  return { manifests, discovered };
}

describe("generation config bulk snapshot", () => {
  it("resolves identical config and sources as unbatched resolution while dropping SQL queries from O(N) to O(1)", async () => {
    const { manifests, discovered } = buildFixtureSet(24);
    const totalIntegrations = manifests.length; // 25

    // Unbatched baseline
    const unbatched = new Map<string, Record<string, unknown>>();
    for (const item of discovered) {
      const m = item.manifest as unknown as IntegrationManifest;
      unbatched.set(m.id, await resolveConfigWithSources(m, item.directory));
    }
    expect(mockDbState.queryCounts.get("integration_config")).toBe(totalIntegrations);
    expect(mockDbState.queryCounts.get("extension_setting")).toBe(totalIntegrations);
    expect(mockDbState.queryCounts.get("installed_extension")).toBe(totalIntegrations);
    expect(mockDbState.queryCounts.get("integration_secret")).toBe(totalIntegrations);

    // Batched via loadGenerationConfigSnapshot + resolveConfigWithSources
    mockDbState.queryCounts.clear();
    const snapshot = await loadGenerationConfigSnapshot();
    const batched = new Map<string, Record<string, unknown>>();
    for (const item of discovered) {
      const m = item.manifest as unknown as IntegrationManifest;
      batched.set(m.id, await resolveConfigWithSources(m, item.directory, snapshot));
    }
    expect(mockDbState.queryCounts.get("integration_config")).toBe(1);
    expect(mockDbState.queryCounts.get("extension_setting")).toBe(1);
    expect(mockDbState.queryCounts.get("installed_extension")).toBe(1);
    expect(mockDbState.queryCounts.get("integration_secret")).toBe(1);

    for (const m of manifests) {
      expect(batched.get(m.id)).toEqual(unbatched.get(m.id));
    }

    // Batched end-to-end through prepareGenerationConfig
    mockDbState.queryCounts.clear();
    const { configOf, hostedTransitousAllowed } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    expect(hostedTransitousAllowed).toBe(true);
    for (const item of discovered) {
      const m = item.manifest as unknown as IntegrationManifest;
      const cfg = await configOf(m, item.directory);
      const expectedValues = Object.fromEntries(
        Object.entries(unbatched.get(m.id) as Record<string, { value: unknown }>).map(
          ([k, entry]) => [k, entry.value],
        ),
      );
      expect(cfg).toEqual(expectedValues);
    }
    expect(mockDbState.queryCounts.get("integration_config")).toBe(1);
    expect(mockDbState.queryCounts.get("extension_setting")).toBe(1);
    expect(mockDbState.queryCounts.get("installed_extension")).toBe(1);
    expect(mockDbState.queryCounts.get("integration_secret")).toBe(1);
  });

  it("skips querying integration_secret when the secrets key is not configured", async () => {
    const { discovered } = buildFixtureSet(5);
    vi.stubEnv("OPENMAPX_SECRETS_KEY", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");

    const { configOf } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    for (const item of discovered) {
      await configOf(item.manifest as unknown as IntegrationManifest, item.directory);
    }

    expect(mockDbState.queryCounts.get("integration_config")).toBe(1);
    expect(mockDbState.queryCounts.get("extension_setting")).toBe(1);
    expect(mockDbState.queryCounts.get("integration_secret") ?? 0).toBe(0);
  });

  it("does not prefetch from DB when prepareGenerationConfig is given a custom resolver", async () => {
    const { discovered } = buildFixtureSet(3);
    const customResolve = vi.fn(async () => ({
      enabled: { value: true, source: "default" as const },
    }));

    const { configOf } = await prepareGenerationConfig(discovered, customResolve, new Map());
    for (const item of discovered) {
      await configOf(item.manifest as unknown as IntegrationManifest, item.directory);
    }

    expect(mockDbState.queryCounts.size).toBe(0);
    expect(customResolve).toHaveBeenCalledTimes(discovered.length);
  });

  it("preserves fail-closed transit-motis semantics and layer isolation when integration_config fails", async () => {
    const { discovered } = buildFixtureSet(3);
    mockDbState.failTables.add("integration_config");

    const { configOf, hostedTransitousAllowed } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    expect(hostedTransitousAllowed).toBe(false);

    const motisItem = discoveredAt(discovered, 0);
    const motis = await configOf(
      motisItem.manifest as unknown as IntegrationManifest,
      motisItem.directory,
    );
    expect(motis.hostedPrimary).toBeUndefined();

    const svc1Item = discoveredAt(discovered, 1);
    const svc1 = await configOf(
      svc1Item.manifest as unknown as IntegrationManifest,
      svc1Item.directory,
    );
    // DB layer failed -> default region, while extension settings & vault secrets still applied
    expect(svc1.region).toBe("default-region");
    expect(svc1.apiUrl).toBe("https://ext-svc1.example");
    expect(svc1.apiKey).toBe("ext-secret-svc1");
    expect(svc1.vaultToken).toBe("vault-token-1");
  });

  it("preserves fail-closed transit-motis semantics and layer isolation when extension_setting fails", async () => {
    const { discovered } = buildFixtureSet(3);
    mockDbState.failTables.add("extension_setting");

    const { configOf, hostedTransitousAllowed } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    expect(hostedTransitousAllowed).toBe(false);

    const motisItem = discoveredAt(discovered, 0);
    const motis = await configOf(
      motisItem.manifest as unknown as IntegrationManifest,
      motisItem.directory,
    );
    expect(motis.hostedPrimary).toBeUndefined();

    const svc1Item = discoveredAt(discovered, 1);
    const svc1 = await configOf(
      svc1Item.manifest as unknown as IntegrationManifest,
      svc1Item.directory,
    );
    // DB config & vault secrets still applied even though extension settings failed
    expect(svc1.region).toBe("eu");
    expect(svc1.apiUrl).toBe("https://db-svc1.example");
    expect(svc1.apiKey).toBe("vault-overridden");
    expect(svc1.vaultToken).toBe("vault-token-1");
  });

  it("preserves fail-closed transit-motis semantics when installed_extension fails", async () => {
    const { discovered } = buildFixtureSet(3);
    mockDbState.failTables.add("installed_extension");

    const { configOf, hostedTransitousAllowed } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    expect(hostedTransitousAllowed).toBe(false);

    const motisItem = discoveredAt(discovered, 0);
    const motis = await configOf(
      motisItem.manifest as unknown as IntegrationManifest,
      motisItem.directory,
    );
    expect(motis.hostedPrimary).toBeUndefined();
  });

  it("warns once and isolates integration_secret query failures without blocking other layers", async () => {
    const { discovered } = buildFixtureSet(3);
    mockDbState.failTables.add("integration_secret");
    const warn = vi.spyOn(processLogger, "warn").mockImplementation(() => {});

    const { configOf, hostedTransitousAllowed } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    expect(hostedTransitousAllowed).toBe(true);

    const motisItem = discoveredAt(discovered, 0);
    const motis = await configOf(
      motisItem.manifest as unknown as IntegrationManifest,
      motisItem.directory,
    );
    expect(motis.hostedPrimary).toBe(true);

    const svc1Item = discoveredAt(discovered, 1);
    const svc1 = await configOf(
      svc1Item.manifest as unknown as IntegrationManifest,
      svc1Item.directory,
    );
    expect(svc1.region).toBe("eu");
    expect(svc1.apiUrl).toBe("https://ext-svc1.example");
    expect(svc1.apiKey).toBe("ext-secret-svc1");
    expect(svc1.vaultToken).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ component: "secrets" }),
      "Failed to query vault secrets",
    );
  });

  it("allows env layer to explicitly re-enable transit-motis hostedPrimary even when all DB layers fail", async () => {
    const { discovered } = buildFixtureSet(2);
    mockDbState.failTables.add("integration_config");
    mockDbState.failTables.add("extension_setting");
    mockDbState.failTables.add("integration_secret");
    vi.stubEnv("INTEGRATION_TRANSIT_MOTIS_HOSTED_PRIMARY", "true");
    vi.spyOn(processLogger, "warn").mockImplementation(() => {});

    const { configOf, hostedTransitousAllowed } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );
    expect(hostedTransitousAllowed).toBe(true);

    const motisItem = discoveredAt(discovered, 0);
    const motis = await configOf(
      motisItem.manifest as unknown as IntegrationManifest,
      motisItem.directory,
    );
    expect(motis.hostedPrimary).toBe(true);
  });

  it("isolates a corrupted vault secret to its own key without breaking other keys or integrations", async () => {
    const { discovered } = buildFixtureSet(3);
    const bad = encrypt("broken", secretAad.integrationSecret("svc-1", "corruptedToken"));
    mockDbState.integrationSecretRows.push({
      integrationId: "svc-1",
      key: "corruptedToken",
      ...bad,
      ciphertext: flipByte(bad.ciphertext),
      createdAt: new Date(0),
      updatedAt: new Date(0),
      updatedByUserId: null,
      ownerExtensionId: null,
    });
    const warn = vi.spyOn(processLogger, "warn").mockImplementation(() => {});

    const { configOf } = await prepareGenerationConfig(
      discovered,
      resolveConfigWithSources,
      new Map(),
    );

    const svc1Item = discoveredAt(discovered, 1);
    const svc1 = await configOf(
      svc1Item.manifest as unknown as IntegrationManifest,
      svc1Item.directory,
    );
    const svc2Item = discoveredAt(discovered, 2);
    const svc2 = await configOf(
      svc2Item.manifest as unknown as IntegrationManifest,
      svc2Item.directory,
    );

    expect(svc1.corruptedToken).toBeUndefined();
    expect(svc1.vaultToken).toBe("vault-token-1");
    expect(svc2.vaultToken).toBe("vault-token-2");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        component: "secrets",
        integrationId: "svc-1",
        secretKey: "corruptedToken",
      }),
      "Failed to decrypt a secret",
    );
  });
});
