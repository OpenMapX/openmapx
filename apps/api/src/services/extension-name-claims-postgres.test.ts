import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../db/schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

const repo = "https://github.com/openmapx/openconditions";
const otherRepo = "https://github.com/someone-else/openconditions";
const claims = [
  { kind: "database-role" as const, name: "openconditions_ingest", source: repo },
  { kind: "database-schema" as const, name: "conditions", source: repo },
  { kind: "integration" as const, name: "openconditions", source: "https://github.com/openmapx" },
  { kind: "service" as const, name: "openconditions-ingest", source: repo },
];

dbDescribe("extension name claims on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  let names: typeof import("./extension-name-claims");
  let ownership: typeof import("./extension-component-ownership");
  let bindings: typeof import("./capability-bindings");
  let configurationInput: typeof import("./configuration-input");

  const installedExtension = async (id: string) => {
    await fixture.db.insert(schema.installedExtension).values({
      id,
      name: id,
      installedVersion: "1.0.0",
      manifest: {},
      lastOperationId: "tx",
      sourceTrust: "community",
    });
  };
  const installedComponent = async (
    extensionId: string,
    kind: "service" | "integration",
    componentId: string,
  ) => {
    await fixture.db
      .insert(schema.installedExtension)
      .values({
        id: extensionId,
        name: extensionId,
        installedVersion: "1.0.0",
        manifest: {},
        lastOperationId: "tx",
      })
      .onConflictDoNothing();
    await fixture.db.insert(schema.installedExtensionComponent).values({
      extensionId,
      kind,
      componentId,
    });
  };
  const insertServiceSecret = async (
    serviceId: string,
    key: string,
    options: { ownerExtensionId: string | null },
  ) => {
    await fixture.db.insert(schema.serviceSecret).values({
      serviceId,
      key,
      ciphertext: "c",
      iv: "i",
      tag: "t",
      keyVersion: 1,
      ownerExtensionId: options.ownerExtensionId,
    });
  };
  const insertSetting = async (extensionId: string, key: string) => {
    await fixture.db.insert(schema.extensionSetting).values({
      extensionId,
      key,
      value: "x",
      targets: [],
    });
  };

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
    vi.doMock("../integration-host", () => ({ getAllIntegrations: () => [] }));
    vi.doMock("./service-registry", () => ({ getServiceRegistry: () => ({ list: () => [] }) }));
    names = await import("./extension-name-claims");
    ownership = await import("./extension-component-ownership");
    bindings = await import("./capability-bindings");
    configurationInput = await import("./configuration-input");
  }, 90_000);

  afterAll(async () => {
    vi.doUnmock("../db");
    vi.doUnmock("../integration-host");
    vi.doUnmock("./service-registry");
    vi.unstubAllEnvs();
    await fixture?.stop();
  });

  beforeEach(async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", randomBytes(32).toString("base64url"));
    for (const table of [
      "extension_name_claim",
      "extension_setting",
      "service_secret",
      "service_config",
      "integration_config",
      "integration_secret",
      "capability_binding",
      "installed_extension_component",
      "installed_extension",
    ])
      await fixture.sql.unsafe(`DELETE FROM ${table}`);
  });

  it("lets the owner re-claim and refuses anyone else, before and after a kept-data uninstall", async () => {
    await installedExtension("openconditions");
    expect(
      await fixture.db.transaction((tx) => names.claimNames(tx, "openconditions", claims)),
    ).toEqual(claims);
    expect(
      await fixture.db.transaction((tx) => names.claimNames(tx, "openconditions", claims)),
    ).toEqual([]);
    const refusals = async () => {
      await expect(names.assertNamesClaimable("openconditions", claims)).resolves.toBeUndefined();
      await expect(
        names.assertNamesClaimable("imposter", [
          { kind: "service", name: "openconditions-ingest", source: otherRepo },
        ]),
      ).rejects.toThrow('Service id "openconditions-ingest" belongs to extension "openconditions"');
      await expect(
        names.assertNamesClaimable("openconditions", [
          { kind: "service", name: "openconditions-ingest", source: otherRepo },
        ]),
      ).rejects.toThrow(
        /was installed by extension "openconditions" from .*; this manifest comes from/,
      );
      await expect(
        names.assertNamesClaimable("imposter", [
          { kind: "database-role", name: "openconditions_ingest", source: otherRepo },
        ]),
      ).rejects.toThrow(
        'Database role "openconditions_ingest" belongs to extension "openconditions"',
      );
      await expect(
        names.assertNamesClaimable("imposter", [
          { kind: "database-schema", name: "conditions", source: repo },
        ]),
      ).rejects.toThrow('Database schema "conditions" belongs to extension "openconditions"');
      await expect(
        names.assertNamesClaimable("imposter", [
          { kind: "integration", name: "openconditions", source: "verified" },
        ]),
      ).rejects.toThrow('Integration id "openconditions" belongs to extension "openconditions"');
    };
    await refusals();
    // A kept-data uninstall removes the bookkeeping row and keeps the claims.
    await fixture.db
      .delete(schema.installedExtension)
      .where(eq(schema.installedExtension.id, "openconditions"));
    await refusals();
    expect(await names.claimsOf("openconditions")).toEqual(claims);
  });

  it("refuses a second extension that asks for a retained name before any mutation", async () => {
    await fixture.db.transaction((tx) => names.claimNames(tx, "openconditions", claims));
    await insertSetting("openconditions", "relayToken");
    const wanted = [
      { kind: "service" as const, name: "fresh-service", source: otherRepo },
      { kind: "database-role" as const, name: "openconditions_ingest", source: otherRepo },
    ];
    await expect(names.assertNamesClaimable("imposter", wanted)).rejects.toThrow(
      'Database role "openconditions_ingest" belongs to extension "openconditions"',
    );
    // Claiming inside the install transaction refuses too, and inserts nothing.
    await expect(
      fixture.db.transaction((tx) => names.claimNames(tx, "imposter", wanted)),
    ).rejects.toThrow(
      'Database role "openconditions_ingest" belongs to extension "openconditions"',
    );
    expect(await names.claimsOf("imposter")).toEqual([]);
    expect(await names.claimedExtensionIds()).toEqual(["openconditions"]);
  });

  it("keeps the extension publisher until purge even with disjoint component names", async () => {
    const id = "openconditions";
    const publisher = { kind: "extension" as const, name: id, source: "original" };
    await installedExtension(id);
    await fixture.db.transaction((tx) => names.claimNames(tx, id, [...claims, publisher]));
    await insertSetting(id, "relayToken");
    await fixture.db.delete(schema.installedExtension).where(eq(schema.installedExtension.id, id));
    const replacement = [
      { ...publisher, source: "replacement" },
      { kind: "service" as const, name: "fresh-service", source: otherRepo },
    ];
    await expect(names.assertNamesClaimable(id, replacement)).rejects.toThrow(
      /same source.*purge/i,
    );
    await expect(
      fixture.db.transaction((tx) => names.claimNames(tx, id, replacement)),
    ).rejects.toThrow(/same source.*purge/i);
    await fixture.db
      .delete(schema.extensionSetting)
      .where(eq(schema.extensionSetting.extensionId, id));
    await fixture.db.transaction((tx) => names.releaseNameClaims(tx, id));
    await expect(names.assertNamesClaimable(id, replacement)).resolves.toBeUndefined();
  });

  it("frees the names when the claims are released", async () => {
    await fixture.db.transaction((tx) => names.claimNames(tx, "openconditions", claims));
    await fixture.db.transaction((tx) =>
      names.releaseNameClaims(tx, "openconditions", [claims[3] as (typeof claims)[number]]),
    );
    expect((await names.claimsOf("openconditions")).map((claim) => claim.kind)).toEqual([
      "database-role",
      "database-schema",
      "integration",
    ]);
    await fixture.db.transaction((tx) => names.releaseNameClaims(tx, "openconditions"));
    await expect(
      names.assertNamesClaimable("imposter", [
        { kind: "service", name: "openconditions-ingest", source: otherRepo },
      ]),
    ).resolves.toBeUndefined();
  });

  it("lists every extension that holds a claim or a setting", async () => {
    await fixture.db.transaction((tx) =>
      names.claimNames(tx, "alpha", [{ kind: "service", name: "alpha-svc", source: "verified" }]),
    );
    await insertSetting("beta", "token");
    await insertSetting("alpha", "token");
    expect(await names.claimedExtensionIds()).toEqual(["alpha", "beta"]);
  });

  it("refuses an extension id that is a fixed path of the admin routes", async () => {
    await expect(
      names.assertNamesClaimable("catalog", [
        { kind: "service", name: "catalog-svc", source: "verified" },
      ]),
    ).rejects.toThrow('Id "catalog" is reserved by OpenMapX');
  });

  it("refuses components whose retained rows carry another owner", async () => {
    await insertServiceSecret("openconditions-ingest", "SOME_TOKEN", {
      ownerExtensionId: "openconditions",
    });
    await expect(
      names.assertNoForeignConfigurationRows("imposter", [
        { kind: "service", id: "openconditions-ingest" },
      ]),
    ).rejects.toThrow(
      'Stored settings of service "openconditions-ingest" belong to extension "openconditions"',
    );
    await fixture.db.insert(schema.capabilityBinding).values({
      integrationId: "crowd-reports",
      capability: "relay",
      serviceId: "openconditions-ingest",
      ownerExtensionId: "openconditions",
    });
    await expect(
      names.assertNoForeignConfigurationRows("imposter", [
        { kind: "integration", id: "crowd-reports" },
      ]),
    ).rejects.toThrow(
      'Stored settings of integration "crowd-reports" belong to extension "openconditions"',
    );
    await expect(
      names.assertNoForeignConfigurationRows("openconditions", [
        { kind: "service", id: "openconditions-ingest" },
        { kind: "integration", id: "crowd-reports" },
      ]),
    ).resolves.toBeUndefined();
  });

  it("tags the configuration rows of an extension's components, and leaves another owner's", async () => {
    await insertServiceSecret("demo", "DEMO_TOKEN", { ownerExtensionId: null });
    await fixture.db.insert(schema.serviceConfig).values({ serviceId: "demo", config: {} });
    await fixture.db
      .insert(schema.integrationConfig)
      .values({ integrationId: "demo-int", config: {} });
    await fixture.db.insert(schema.integrationSecret).values({
      integrationId: "demo-int",
      key: "token",
      ciphertext: "c",
      iv: "i",
      tag: "t",
      keyVersion: 1,
    });
    await fixture.db.insert(schema.capabilityBinding).values({
      integrationId: "demo-int",
      capability: "relay",
      serviceId: "demo",
    });
    await insertServiceSecret("other", "TOKEN", { ownerExtensionId: "other-ext" });
    await fixture.db.transaction((tx) =>
      names.tagOwnedConfigurationRows(tx, "demo-ext", [
        { kind: "service", id: "demo" },
        { kind: "service", id: "other" },
        { kind: "integration", id: "demo-int" },
      ]),
    );
    const owners = await fixture.sql<{ owner: string | null }[]>`
      SELECT owner_extension_id AS owner FROM service_secret WHERE service_id = 'demo'
      UNION ALL SELECT owner_extension_id FROM service_config
      UNION ALL SELECT owner_extension_id FROM integration_config
      UNION ALL SELECT owner_extension_id FROM integration_secret
      UNION ALL SELECT owner_extension_id FROM capability_binding`;
    expect(owners.map((row) => row.owner)).toEqual(Array(5).fill("demo-ext"));
    const [other] = await fixture.db
      .select({ owner: schema.serviceSecret.ownerExtensionId })
      .from(schema.serviceSecret)
      .where(eq(schema.serviceSecret.serviceId, "other"));
    expect(other?.owner).toBe("other-ext");
  });

  it("tags a row written for an installed component with its extension", async () => {
    await installedComponent("demo-ext", "integration", "demo-int");
    expect(await ownership.ownerExtensionOf("integration", "demo-int")).toBe("demo-ext");
    expect(await ownership.ownerExtensionOf("service", "demo-int")).toBeNull();
    await bindings.setBinding({ integrationId: "demo-int", capability: "relay" }, "demo");
    await bindings.setBinding({ integrationId: "loose-int", capability: "relay" }, "demo");
    const rows = await fixture.db
      .select({
        integrationId: schema.capabilityBinding.integrationId,
        owner: schema.capabilityBinding.ownerExtensionId,
      })
      .from(schema.capabilityBinding)
      .orderBy(schema.capabilityBinding.integrationId);
    expect(rows).toEqual([
      { integrationId: "demo-int", owner: "demo-ext" },
      { integrationId: "loose-int", owner: null },
    ]);
  });

  it("tags a binding a configuration import writes inside its transaction", async () => {
    await installedComponent("import-ext", "integration", "import-int");
    await fixture.db.transaction(async (tx) => {
      await bindings.upsertBinding(tx, {
        integrationId: "import-int",
        capability: "relay",
        serviceId: "demo",
      });
    });
    const [row] = await fixture.db
      .select({ owner: schema.capabilityBinding.ownerExtensionId })
      .from(schema.capabilityBinding)
      .where(eq(schema.capabilityBinding.integrationId, "import-int"));
    expect(row).toEqual({ owner: "import-ext" });
  });

  it("builds the configuration input although an uninstalled extension left a secret row", async () => {
    await insertServiceSecret("gone-service", "TOKEN", { ownerExtensionId: "demo-ext" });
    await fixture.db
      .insert(schema.serviceConfig)
      .values({ serviceId: "gone-service", config: {}, ownerExtensionId: "demo-ext" });
    await fixture.db
      .insert(schema.integrationConfig)
      .values({ integrationId: "gone-int", config: {}, ownerExtensionId: "demo-ext" });
    await insertSetting("demo-ext", "relayToken");
    const payload = await configurationInput.buildConfigurationInput();
    expect(payload.serviceSecrets.map((entry) => entry.serviceId)).not.toContain("gone-service");
    expect(payload.serviceConfigs.map((entry) => entry.serviceId)).not.toContain("gone-service");
  });

  it("leaves out a readable orphan row but refuses one it cannot read", async () => {
    // The fixture's ciphertext does not decrypt: an unreadable row stays strict.
    await insertServiceSecret("gone-service", "TOKEN", { ownerExtensionId: null });
    await expect(configurationInput.buildConfigurationInput()).rejects.toThrow(
      "Configuration acquisition unavailable",
    );
    await fixture.sql`DELETE FROM service_secret`;
    await fixture.db.insert(schema.serviceConfig).values({ serviceId: "gone-service", config: {} });
    const withConfig = await configurationInput.buildConfigurationInput();
    expect(JSON.stringify(withConfig)).not.toContain("gone-service");
    await fixture.db
      .update(schema.serviceConfig)
      .set({ ownerExtensionId: "demo-ext" })
      .where(and(eq(schema.serviceConfig.serviceId, "gone-service")));
    await expect(configurationInput.buildConfigurationInput()).resolves.toBeDefined();
  });
});
