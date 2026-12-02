import { randomBytes } from "node:crypto";
import { services as coreServices } from "@openmapx/core/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtensionSettingRow } from "../../db/schema";

vi.mock("../../db", () => ({ db: {} }));

const {
  describeExtensionSettings,
  extensionSettingProblems,
  extensionSettingValueProblems,
  managedSettingTargets,
  projectExtensionSettings,
  sealExtensionSettings,
  storedSettingAttention,
} = await import("../extension-settings");
const { decrypt, encrypt, secretAad } = await import("../secrets");
const { openAdministrativeConfigurationRead, withAdministrativeConfigurationReadScope } =
  await import("../administrative-configuration-context");
const { resolveServiceConfigWithSourcesStrict } = await import("../service-config-resolver");
const { resolveServiceVaultSecretsStrict } = await import("../service-secrets");

type ExtensionManifest = coreServices.ExtensionManifest;
type ServiceManifest = coreServices.ServiceManifest;
const { capabilitySecretKey } = coreServices;

const RELAY_TOKEN = 's3cr$t\n"x"';

function serviceManifest(
  id: string,
  properties: Record<string, Record<string, unknown>>,
  required: string[],
  extra: Partial<ServiceManifest> = {},
): ServiceManifest {
  return {
    id,
    name: id,
    version: "1.0.0",
    quality: "community",
    container: { image: `ghcr.io/example/${id}`, tag: "1.0.0", memory: "256m" },
    configSchema: { type: "object", properties, required },
    ...extra,
  } as ServiceManifest;
}

const secret = { type: "string", "x-openmapx-secret": true };
const ingest = serviceManifest(
  "ingest",
  {
    OPENCONDITIONS_SECRETS_KEY: secret,
    OPENCONDITIONS_INSTANCE_ID: { type: "string" },
    OPENCONDITIONS_RELAY_TOKEN: secret,
    OPENCONDITIONS_LOG_LEVEL: { type: "string", default: "info" },
    PORT: { type: "string" },
  },
  [
    "OPENCONDITIONS_SECRETS_KEY",
    "OPENCONDITIONS_INSTANCE_ID",
    "OPENCONDITIONS_RELAY_TOKEN",
    "OPENCONDITIONS_LOG_LEVEL",
  ],
  { provides: ["road-conditions-feed"] } as Partial<ServiceManifest>,
);
const contributions = serviceManifest(
  "contributions",
  { OPENCONDITIONS_RELAY_TOKEN: secret, OPENCONDITIONS_UPSTREAM: { type: "string" } },
  ["OPENCONDITIONS_RELAY_TOKEN", "OPENCONDITIONS_UPSTREAM"],
);
const services = new Map<string, ServiceManifest>([
  ["ingest", ingest],
  ["contributions", contributions],
]);
const integrations = new Map([
  [
    "oc",
    {
      configSchema: {
        type: "object",
        properties: { relayToken: secret, region: { type: "string" } },
      },
    },
  ],
]);

const fullConfig: NonNullable<ExtensionManifest["config"]> = [
  {
    key: "secretsKey",
    secret: true,
    generated: true,
    targets: [{ component: "service:ingest", key: "OPENCONDITIONS_SECRETS_KEY" }],
  },
  {
    key: "instanceId",
    targets: [{ component: "service:ingest", key: "OPENCONDITIONS_INSTANCE_ID" }],
  },
  {
    key: "relayToken",
    secret: true,
    targets: [
      { component: "service:ingest", key: "OPENCONDITIONS_RELAY_TOKEN" },
      { component: "integration:oc", key: "relayToken" },
      { component: "service:contributions", key: "OPENCONDITIONS_RELAY_TOKEN" },
    ],
  },
  { key: "operatorToken", secret: true, targets: [{ capability: "road-conditions-feed" }] },
];

function extensionManifest(
  config: NonNullable<ExtensionManifest["config"]> = fullConfig,
  optionalIngest = false,
): ExtensionManifest {
  return {
    id: "demo-ext",
    name: "Demo",
    version: "1.0.0",
    platform: "1.0",
    services: [
      {
        repo: "https://github.com/example/demo",
        service: "ingest",
        ...(optionalIngest ? { optional: true } : {}),
      },
      { repo: "https://github.com/example/demo", service: "contributions", optional: true },
    ],
    integrations: [
      { artifact: "https://example.test/oc.tar.gz", sha256: "a".repeat(64), id: "oc" },
    ],
    config,
  } as ExtensionManifest;
}
const manifest = extensionManifest();
const manifestWithout = (targetKey: string) =>
  extensionManifest(
    fullConfig.filter(
      (entry) =>
        !entry.targets.some((target) => "key" in target && target.key === targetKey) ||
        entry.targets.length > 1,
    ),
  );
const manifestTargeting = (targetKey: string, entry: Record<string, unknown> = {}) =>
  extensionManifest([
    ...fullConfig,
    { key: "port", targets: [{ component: "service:ingest", key: targetKey }], ...entry },
  ]);
const manifestWithCapabilityTarget = (capability: string) =>
  extensionManifest([
    ...fullConfig.filter((entry) => entry.key !== "operatorToken"),
    { key: "operatorToken", secret: true, targets: [{ capability }] },
  ]);
const servicesWithNumberField = (key: string) =>
  new Map([
    ...services,
    [
      "ingest",
      {
        ...ingest,
        configSchema: {
          ...ingest.configSchema,
          properties: { ...ingestProperties(), [key]: { type: "integer" } },
        },
      },
    ],
  ]) as Map<string, ServiceManifest>;
function ingestProperties(): Record<string, unknown> {
  return (ingest.configSchema as { properties: Record<string, unknown> }).properties;
}

function row(
  key: string,
  targets: ExtensionSettingRow["targets"],
  value: string,
  isSecret: boolean,
  extensionId = "demo-ext",
): ExtensionSettingRow {
  const sealed = isSecret ? encrypt(value, secretAad.extensionSetting(extensionId, key)) : null;
  return {
    extensionId,
    key,
    value: sealed ? null : value,
    ciphertext: sealed?.ciphertext ?? null,
    iv: sealed?.iv ?? null,
    tag: sealed?.tag ?? null,
    keyVersion: sealed?.keyVersion ?? null,
    targets,
    generated: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

let rows: ExtensionSettingRow[];

beforeAll(() => {
  vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
  vi.stubEnv("OPENMAPX_SECRETS_KEY", randomBytes(32).toString("base64url"));
  rows = [
    row(
      "instanceId",
      [{ component: "service:ingest", key: "OPENCONDITIONS_INSTANCE_ID" }],
      "maps.example.org",
      false,
    ),
    row(
      "relayToken",
      [
        { component: "service:ingest", key: "OPENCONDITIONS_RELAY_TOKEN" },
        { component: "integration:oc", key: "relayToken" },
        { component: "service:contributions", key: "OPENCONDITIONS_RELAY_TOKEN" },
      ],
      RELAY_TOKEN,
      true,
    ),
    row("operatorToken", [{ capability: "road-conditions-feed" }], "operator-token", true),
  ];
});
afterAll(() => vi.unstubAllEnvs());

function withRead<T>(
  input: { extensionSettingRows: readonly ExtensionSettingRow[] },
  run: (read: ReturnType<typeof openAdministrativeConfigurationRead>) => Promise<T>,
): Promise<T> {
  const read = openAdministrativeConfigurationRead({
    services: [],
    integrations: [],
    env: {},
    serviceRows: [],
    integrationRows: [],
    serviceSecretRows: [],
    integrationSecretRows: [],
    ...input,
  });
  return withAdministrativeConfigurationReadScope(read, () => run(read));
}
const ingestInput = {
  id: "ingest",
  configSchema: ingest.configSchema,
  isBuiltIn: false,
};

describe("extension setting problems", () => {
  it("accepts a manifest whose entries cover what its services require", () => {
    expect(extensionSettingProblems(manifest, services, integrations)).toEqual([]);
  });

  it("requires every required key of a non-optional service to be covered", () => {
    expect(
      extensionSettingProblems(
        manifestWithout("OPENCONDITIONS_SECRETS_KEY"),
        services,
        integrations,
      ),
    ).toEqual([
      'Service "ingest" requires "OPENCONDITIONS_SECRETS_KEY", which no config entry of the extension sets',
    ]);
    expect(
      extensionSettingProblems(
        extensionManifest(manifestWithout("OPENCONDITIONS_SECRETS_KEY").config, true),
        services,
        integrations,
      ),
    ).toEqual([]);
  });

  it("refuses a secret mismatch between entry and target field", () => {
    expect(
      extensionSettingProblems(
        manifestTargeting("OPENCONDITIONS_SECRETS_KEY"),
        services,
        integrations,
      ).join("\n"),
    ).toMatch(/must be marked secret/);
    expect(
      extensionSettingProblems(manifestTargeting("PORT", { secret: true }), services, integrations),
    ).toEqual([
      'config "port" is marked secret, so it cannot set "PORT" of service "ingest", which is not a secret field',
    ]);
  });

  it("refuses a target key the component does not declare", () => {
    expect(
      extensionSettingProblems(manifestTargeting("UNDECLARED"), services, integrations),
    ).toEqual(['config "port" sets "UNDECLARED", which service "ingest" does not declare']);
  });

  it("refuses a non-secret target field that is not a string", () => {
    expect(
      extensionSettingProblems(
        manifestTargeting("PORT"),
        servicesWithNumberField("PORT"),
        integrations,
      ),
    ).toEqual(['config "port" sets "PORT" of service "ingest", which is not a string field']);
  });

  it("refuses a capability target no platform service consumes or no service of the extension provides", () => {
    expect(
      extensionSettingProblems(
        manifestWithCapabilityTarget("vendor/unknown"),
        services,
        integrations,
      ),
    ).toEqual([
      'config "operatorToken" targets capability "vendor/unknown", which no platform service consumes',
    ]);
    const withoutProvider = new Map(services);
    withoutProvider.set("ingest", { ...ingest, provides: [] } as ServiceManifest);
    expect(extensionSettingProblems(manifest, withoutProvider, integrations)).toEqual([
      'config "operatorToken" targets capability "road-conditions-feed", which no service of the extension provides',
    ]);
  });
});

describe("checking entered values against their target fields", () => {
  const logLevelField = { type: "string", enum: ["info", "debug"] };
  const servicesWithLogLevel = new Map([
    ...services,
    [
      "ingest",
      {
        ...ingest,
        configSchema: {
          ...ingest.configSchema,
          properties: { ...ingestProperties(), LOG_LEVEL: logLevelField },
        },
      },
    ],
    [
      "contributions",
      {
        ...contributions,
        configSchema: {
          ...contributions.configSchema,
          properties: {
            ...(contributions.configSchema as { properties: Record<string, unknown> }).properties,
            LOG_LEVEL: { type: "string", maxLength: 4 },
          },
        },
      },
    ],
  ]) as Map<string, ServiceManifest>;
  const withLogLevel = (entry: Record<string, unknown> = {}) =>
    extensionManifest([
      ...fullConfig,
      {
        key: "logLevel",
        targets: [
          { component: "service:ingest", key: "LOG_LEVEL" },
          { component: "service:contributions", key: "LOG_LEVEL" },
        ],
        ...entry,
      },
    ]);

  it("refuses a value any target field refuses, naming the component and the reason", () => {
    expect(
      extensionSettingValueProblems(
        withLogLevel(),
        { logLevel: "off" },
        servicesWithLogLevel,
        integrations,
      ),
    ).toEqual([
      {
        key: "logLevel",
        reason: 'service "ingest" refuses it: "LOG_LEVEL" must be one of: info, debug',
      },
    ]);
    expect(
      extensionSettingValueProblems(
        withLogLevel(),
        { logLevel: "debug" },
        servicesWithLogLevel,
        integrations,
      ),
    ).toEqual([
      {
        key: "logLevel",
        reason: 'service "contributions" refuses it: "LOG_LEVEL" must have at most 4 characters',
      },
    ]);
    expect(
      extensionSettingValueProblems(
        withLogLevel(),
        { logLevel: "info" },
        servicesWithLogLevel,
        integrations,
      ),
    ).toEqual([]);
  });

  it("refuses an empty value for a required entry and lets an optional one be cleared", () => {
    expect(
      extensionSettingValueProblems(
        withLogLevel(),
        { instanceId: "", relayToken: "", logLevel: "" },
        servicesWithLogLevel,
        integrations,
      ),
    ).toEqual([
      { key: "instanceId", reason: "a value is required" },
      { key: "relayToken", reason: "a value is required" },
    ]);
  });

  it("refuses a default a target field refuses", () => {
    expect(
      extensionSettingProblems(
        withLogLevel({ default: "trace" }),
        servicesWithLogLevel,
        integrations,
      ),
    ).toEqual([
      'config "logLevel" has a default that "LOG_LEVEL" of service "ingest" refuses: "LOG_LEVEL" must be one of: info, debug',
      'config "logLevel" has a default that "LOG_LEVEL" of service "contributions" refuses: "LOG_LEVEL" must have at most 4 characters',
    ]);
  });

  it("leaves a stored value its field no longer accepts out of the projection and reports it", async () => {
    const tightened = serviceManifest(
      "ingest",
      {
        ...ingestProperties(),
        OPENCONDITIONS_INSTANCE_ID: { type: "string", pattern: "^[a-z]+$" },
      },
      [],
    ) as ServiceManifest;
    const resolved = await withRead({ extensionSettingRows: rows }, (read) =>
      resolveServiceConfigWithSourcesStrict(
        { ...ingestInput, configSchema: tightened.configSchema },
        read,
      ),
    );
    expect(resolved.OPENCONDITIONS_INSTANCE_ID).toBeUndefined();
    const stored = rows[0];
    if (!stored) throw new Error("no row");
    expect(
      storedSettingAttention(
        manifest,
        stored,
        new Map([...services, ["ingest", tightened]]),
        integrations,
      ),
    ).toEqual({
      code: "value-refused",
      message:
        'The stored value no longer reaches its targets; enter a new one. service "ingest" refuses it: "OPENCONDITIONS_INSTANCE_ID" has an invalid format',
    });
    expect(storedSettingAttention(manifest, stored, services, integrations)).toBeUndefined();
  });
});

describe("describing extension settings", () => {
  it("says what a human must or may enter", () => {
    expect(
      describeExtensionSettings(manifest, services, integrations, new Set(["secretsKey"])),
    ).toEqual([
      {
        key: "secretsKey",
        secret: true,
        generated: true,
        required: false,
        hasValue: true,
        targets: fullConfig[0]?.targets,
      },
      {
        key: "instanceId",
        secret: false,
        generated: false,
        required: true,
        hasValue: false,
        targets: fullConfig[1]?.targets,
      },
      {
        key: "relayToken",
        secret: true,
        generated: false,
        required: true,
        hasValue: false,
        targets: fullConfig[2]?.targets,
      },
      {
        key: "operatorToken",
        secret: true,
        generated: false,
        required: false,
        hasValue: false,
        targets: fullConfig[3]?.targets,
      },
    ]);
  });
});

describe("sealing extension settings", () => {
  it("encrypts secret values for the job payload and keeps the others plain", () => {
    const sealed = sealExtensionSettings(manifest, {
      instanceId: "maps.example.org",
      relayToken: RELAY_TOKEN,
    });
    expect(sealed).toEqual([
      { key: "instanceId", value: "maps.example.org" },
      { key: "relayToken", sealed: expect.objectContaining({ keyVersion: 1 }) },
    ]);
    expect(JSON.stringify(sealed)).not.toContain("s3cr");
    const relay = sealed[1]?.sealed;
    if (!relay) throw new Error("not sealed");
    expect(decrypt(relay, secretAad.extensionSetting("demo-ext", "relayToken"))).toBe(RELAY_TOKEN);
    expect(() => sealExtensionSettings(manifest, { unknownKey: "x" })).toThrow(/unknownKey/);
  });
});

describe("projecting extension settings", () => {
  it("projects one value onto every target, onto capability consumers, and skips unregistered components", () => {
    const projection = projectExtensionSettings(rows, {
      serviceIds: new Set(["ingest", "data-manager"]),
      integrationIds: new Set(["oc"]),
    });
    expect(projection.serviceSecrets.get("ingest")).toEqual({
      OPENCONDITIONS_RELAY_TOKEN: RELAY_TOKEN,
    });
    expect(projection.serviceValues.get("ingest")).toEqual({
      OPENCONDITIONS_INSTANCE_ID: "maps.example.org",
    });
    expect(projection.integrationSecrets.get("oc")).toEqual({ relayToken: RELAY_TOKEN });
    expect(projection.serviceSecrets.get("data-manager")).toEqual({
      [capabilitySecretKey("road-conditions-feed", "demo-ext")]: "operator-token",
    });
    expect(projection.serviceSecrets.has("contributions")).toBe(false);
  });

  it("names the extension setting that manages each component key", () => {
    expect(managedSettingTargets(rows)).toEqual(
      new Map([
        [
          "service:ingest:OPENCONDITIONS_INSTANCE_ID",
          { extensionId: "demo-ext", key: "instanceId" },
        ],
        [
          "service:ingest:OPENCONDITIONS_RELAY_TOKEN",
          { extensionId: "demo-ext", key: "relayToken" },
        ],
        ["integration:oc:relayToken", { extensionId: "demo-ext", key: "relayToken" }],
        [
          "service:contributions:OPENCONDITIONS_RELAY_TOKEN",
          { extensionId: "demo-ext", key: "relayToken" },
        ],
      ]),
    );
  });

  it("shows a managed key in the service settings view with its source and no missing-required flag", async () => {
    const resolved = await withRead({ extensionSettingRows: rows }, (read) =>
      resolveServiceConfigWithSourcesStrict(ingestInput, read),
    );
    expect(resolved.OPENCONDITIONS_INSTANCE_ID).toEqual({
      value: "maps.example.org",
      source: "extension",
    });
    expect(resolved.OPENCONDITIONS_RELAY_TOKEN).toBeUndefined();
  });

  it("overlays managed secrets and capability tokens on a service's vault", async () => {
    expect(
      await withRead({ extensionSettingRows: rows }, (read) =>
        resolveServiceVaultSecretsStrict("ingest", read),
      ),
    ).toEqual({ OPENCONDITIONS_RELAY_TOKEN: RELAY_TOKEN });
    expect(
      await withRead({ extensionSettingRows: rows }, (read) =>
        resolveServiceVaultSecretsStrict("data-manager", read),
      ),
    ).toEqual({ [capabilitySecretKey("road-conditions-feed", "demo-ext")]: "operator-token" });
  });
});
