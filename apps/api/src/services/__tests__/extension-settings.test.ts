import { randomBytes } from "node:crypto";
import { services as coreServices } from "@openmapx/core/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { missingRequiredConfiguration } from "../../../../../packages/core/src/services/configuration-schema";
import type { ExtensionSettingRow } from "../../db/schema";

vi.mock("../../db", () => ({ db: {} }));

const {
  describeExtensionSettings,
  extensionSettingProblems,
  extensionSettingValueProblems,
  managedCapabilityTokens,
  managedComponentValues,
  managedSettingTargets,
  sealExtensionSettings,
  storedSettingAttention,
} = await import("../extension-settings");
const { reconcileExtensionSettingRows } = await import("../extension-setting-rows");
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
    services: [{ manifest: ingest, directory: "", isBuiltIn: false, enabled: true }] as never,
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
  it("projects one value onto every target and onto capability consumers", () => {
    const ingestSchema = ingest.configSchema as Record<string, unknown>;
    expect(managedComponentValues(rows, "service:ingest", true, ingestSchema)).toEqual({
      OPENCONDITIONS_RELAY_TOKEN: RELAY_TOKEN,
    });
    expect(managedComponentValues(rows, "service:ingest", false, ingestSchema)).toEqual({
      OPENCONDITIONS_INSTANCE_ID: "maps.example.org",
    });
    expect(
      managedComponentValues(rows, "integration:oc", true, integrations.get("oc")?.configSchema),
    ).toEqual({ relayToken: RELAY_TOKEN });
    expect(
      managedComponentValues(
        rows,
        "service:contributions",
        true,
        contributions.configSchema as Record<string, unknown>,
      ),
    ).toEqual({ OPENCONDITIONS_RELAY_TOKEN: RELAY_TOKEN });
    expect(managedCapabilityTokens(rows, "data-manager")).toEqual({
      [capabilitySecretKey("road-conditions-feed", "demo-ext")]: "operator-token",
    });
    expect(managedCapabilityTokens(rows, "ingest")).toEqual({});
  });

  it("limits rows of an installed extension to what its manifest declares, in the entry's form", () => {
    const updated = extensionManifest([
      { key: "instanceId", secret: true, targets: [{ component: "service:ingest", key: "PORT" }] },
      { key: "relayToken", targets: [{ component: "integration:oc", key: "region" }] },
      { key: "operatorToken", secret: true, targets: [{ capability: "road-conditions-feed" }] },
    ]);
    const retained = row(
      "instanceId",
      [{ component: "service:gone", key: "X" }],
      "kept",
      false,
      "gone-ext",
    );
    expect(
      reconcileExtensionSettingRows([...rows, retained], new Map([["demo-ext", updated]])).map(
        (current) => [current.extensionId, current.key, current.targets],
      ),
    ).toEqual([
      ["demo-ext", "operatorToken", [{ capability: "road-conditions-feed" }]],
      ["gone-ext", "instanceId", [{ component: "service:gone", key: "X" }]],
    ]);
    const retargeted = extensionManifest([
      { key: "instanceId", targets: [{ component: "service:ingest", key: "PORT" }] },
    ]);
    expect(
      reconcileExtensionSettingRows(rows, new Map([["demo-ext", retargeted]])).map(
        (current) => current.targets,
      ),
    ).toEqual([[{ component: "service:ingest", key: "PORT" }]]);
  });

  it("asks for a value again when its entry changed whether it is secret", () => {
    const [instance, relay] = rows;
    if (!instance || !relay) throw new Error("no rows");
    const flipped = extensionManifest(
      fullConfig.map((entry) =>
        entry.key === "instanceId"
          ? { ...entry, secret: true }
          : entry.key === "relayToken"
            ? { key: entry.key, targets: entry.targets }
            : entry,
      ),
    );
    expect(storedSettingAttention(flipped, instance, services, integrations)?.code).toBe(
      "value-must-be-entered-again",
    );
    expect(storedSettingAttention(flipped, relay, services, integrations)).toEqual({
      code: "value-must-be-entered-again",
      message:
        "The setting is no longer secret and its value is stored encrypted; it is not moved into clear storage, so enter it again.",
    });
  });

  it("projects the values an install job holds back within that job only", async () => {
    const { currentExtensionSettingRows, withExtensionBeingInstalled } = await import(
      "../extension-setting-rows"
    );
    const noInstalledRows = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
    } as never;
    const [instance] = rows;
    if (!instance) throw new Error("no rows");
    const held = row("instanceId", instance.targets, "next.example.org", false);
    const read = () =>
      currentExtensionSettingRows(rows, noInstalledRows).then((current) =>
        current.filter((entry) => entry.key === "instanceId").map((entry) => entry.value),
      );
    expect(await read()).toEqual(["maps.example.org"]);
    expect(
      await withExtensionBeingInstalled({ manifest, pendingRows: [held] }, async () => read()),
    ).toEqual(["next.example.org"]);
    expect(await read()).toEqual(["maps.example.org"]);
  });

  it("ends the stand-in manifest with the job, also for timers the job started", async () => {
    const { installedExtensionManifests, withExtensionBeingInstalled } = await import(
      "../extension-setting-rows"
    );
    const nothingInstalled = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
    } as never;
    const ids = async () => [...(await installedExtensionManifests(nothingInstalled)).keys()];
    let later: Promise<string[]> | undefined;
    const fired = new Promise<void>((resolve) => {
      withExtensionBeingInstalled({ manifest, pendingRows: [] }, async () => {
        expect(await ids()).toEqual(["demo-ext"]);
        setTimeout(() => {
          later = ids();
          resolve();
        }, 5);
      });
    });
    await fired;
    expect(await later).toEqual([]);
  });

  it("leaves a managed secret out of a service that no longer declares it as a secret field", async () => {
    const removed = row(
      "relayToken",
      [{ component: "service:ingest", key: "REMOVED_SECRET" }],
      "v",
      true,
    );
    expect(
      await withRead({ extensionSettingRows: [removed] }, (read) =>
        resolveServiceVaultSecretsStrict("ingest", read),
      ),
    ).toEqual({});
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
    const secrets = await withRead({ extensionSettingRows: rows }, (read) =>
      resolveServiceVaultSecretsStrict("ingest", read),
    );
    const missing = missingRequiredConfiguration(ingest.configSchema, {
      values: Object.fromEntries(
        Object.entries(resolved).map(([key, entry]) => [key, entry.value]),
      ),
      secretKeys: Object.keys(secrets),
    });
    expect(missing).not.toContain("OPENCONDITIONS_INSTANCE_ID");
    expect(missing).not.toContain("OPENCONDITIONS_RELAY_TOKEN");
    expect(missing).toEqual(["OPENCONDITIONS_SECRETS_KEY"]);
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
