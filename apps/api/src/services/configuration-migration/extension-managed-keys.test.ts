import { describe, expect, it, vi } from "vitest";

const managedRow = {
  extensionId: "demo-ext",
  key: "relayToken",
  value: null,
  ciphertext: "sealed",
  iv: "iv",
  tag: "tag",
  keyVersion: 1,
  targets: [
    { component: "integration:example", key: "TOKEN" },
    { component: "integration:example", key: "REGION" },
  ],
  generated: false,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
const state = vi.hoisted(() => ({ read: {} as Record<string, unknown> }));
state.read = {
  services: [{ enabled: true, manifest: { id: "overpass", provides: ["osm-query"] } }],
  integrations: [
    {
      id: "example",
      enabled: true,
      manifest: { id: "example", requires: [{ capability: "osm-query", optional: true }] },
      directory: "/x",
    },
  ],
  bindingRows: [],
  bindingRevisionRows: [],
  integrationRows: [],
  serviceRows: [],
  serviceSecretRows: [],
  integrationSecretRows: [],
  extensionSettingRows: [managedRow],
  env: {},
};

vi.mock("../integration-binding-state", async (original) => {
  const actual = await original<typeof import("../integration-binding-state")>();
  return { ...actual, capturedBindingState: vi.fn(() => actual.bindingState("example", [], [])) };
});
vi.mock("../../db", () => ({ db: { select: () => ({ from: async () => [] }) } }));
vi.mock("../administrative-configuration-writer-owner", () => ({
  withAdministrativeConfigurationRead: async (_options: unknown, run: (read: unknown) => unknown) =>
    run(state.read),
  administrativeConfigurationState: () => ({
    connection: { select: () => ({ from: async () => [] }) },
  }),
}));
vi.mock("../../account/auth-policy", async (original) => ({
  ...(await original<typeof import("../../account/auth-policy")>()),
  loadAuthPolicy: async () => ({ revision: "policy-revision" }),
}));
vi.mock("./sources", () => ({
  migrationSources: async () => ({
    revisionId: null,
    sourceRevision: "00000000-0000-4000-8000-000000000001",
    services: [],
  }),
}));
const writable = (secret: boolean) => ({
  source: secret ? "vault" : "database",
  secret,
  writable: true,
  adoption: "direct",
  reason: null,
});
vi.mock("../configuration-ownership-view", () => ({
  integrationOwnershipSnapshot: async () => ({
    revision: "revision",
    ownership: { TOKEN: writable(true), REGION: writable(false), LABEL: writable(false) },
    resolved: {},
  }),
  serviceOwnershipSnapshot: async () => ({ ownership: {}, resolved: {} }),
}));

const { prepareCredentialPlan } = await import("./credential-preview");
const { prepareMigrationPlan } = await import("./preview");

describe("keys an extension setting manages", () => {
  it("are refused by a credential import with the setting's code", async () => {
    const plan = await prepareCredentialPlan(
      {
        version: 1,
        entries: [{ scope: "integration", id: "example", key: "TOKEN", value: "imported" }],
      },
      { entries: [{ scope: "integration", id: "example", key: "TOKEN", action: "import" }] },
      "actor",
    );
    expect(plan.entries).toEqual([
      {
        scope: "integration",
        id: "example",
        key: "TOKEN",
        status: "denied",
        reason: "MANAGED_BY_EXTENSION_SETTING",
      },
    ]);
    expect(plan.overlay.changes).toEqual([]);
  });

  it("are refused by a configuration migration with the setting's code", async () => {
    const plan = await prepareMigrationPlan(
      {
        format: "openmapx-configuration",
        version: 1,
        exportedAt: new Date(0).toISOString(),
        settings: {},
        integrations: [{ integrationId: "example", config: { REGION: "eu", LABEL: "kept" } }],
        serviceConfigs: [],
        bindings: [],
        installations: [],
        prerequisites: [],
      },
      { actorId: "actor", operationKey: "key" } as never,
      false,
    );
    expect(plan.denials).toEqual(["integration:example:REGION:MANAGED_BY_EXTENSION_SETTING"]);
  });
});

it("denies a platform-ordered capability even when the imported binding names an enabled provider", async () => {
  const plan = await prepareMigrationPlan(
    {
      format: "openmapx-configuration",
      version: 1,
      exportedAt: new Date(0).toISOString(),
      settings: {},
      integrations: [],
      serviceConfigs: [],
      installations: [],
      prerequisites: [],
      bindings: [{ integrationId: "example", capability: "osm-query", serviceId: "overpass" }],
    },
    { actorId: "actor", operationKey: "key" } as never,
    false,
  );
  expect(plan.denials).toEqual(["integration:example:osm-query:BINDING_PLATFORM_ORDERED"]);
  expect(plan.overlay.changes).toEqual([]);
});

it("refuses a platform-ordered binding submitted directly to the commit participant", async () => {
  const { prepareIntegrationBindingChange } = await import("../integration-binding-participant");
  const { bindingState } = await import("../integration-binding-state");
  await expect(
    prepareIntegrationBindingChange(
      {
        integrationId: "example",
        capability: "osm-query",
        serviceId: "overpass",
        expectedServiceId: null,
        expectedRevision: bindingState("example", [], []).revision,
      },
      { integrationIds: ["example"] } as never,
    ),
  ).rejects.toMatchObject({ code: "BINDING_PLATFORM_ORDERED" });
});

it("prepares removal of a stored platform-ordered binding against its current revision", async () => {
  const { prepareIntegrationBindingChange, integrationBindingParticipation } = await import(
    "../integration-binding-participant"
  );
  const { bindingState, capturedBindingState } = await import("../integration-binding-state");
  const row = {
    integrationId: "example",
    capability: "osm-query",
    serviceId: "overpass",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ownerExtensionId: null,
    _rowVersion: "1",
  };
  const before = bindingState("example", [row], []);
  vi.mocked(capturedBindingState).mockReturnValueOnce(before);
  const writer = { integrationIds: ["example"] } as never;
  const intent = await prepareIntegrationBindingChange(
    {
      integrationId: "example",
      capability: "osm-query",
      serviceId: null,
      expectedServiceId: "overpass",
      expectedRevision: before.revision,
    },
    writer,
  );
  expect(integrationBindingParticipation(intent, writer).overlay.changes).toMatchObject([
    {
      capability: "osm-query",
      serviceId: null,
      desiredRevision: bindingState("example", [], []).desiredRevision,
    },
  ]);
});
