import { extensionSchemaName } from "@openmapx/core/component-id";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../db/schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("removing an extension's data on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  let removal: typeof import("./extension-data-removal");
  let names: typeof import("./extension-name-claims");

  /** Every kind of row an extension leaves behind, for its service and integration. */
  const seed = async (extensionId: string) => {
    const service = `${extensionId}-svc`;
    const integration = `${extensionId}-int`;
    const owner = { ownerExtensionId: extensionId };
    const sealed = { ciphertext: "c", iv: "i", tag: "t", keyVersion: 1 };
    await fixture.db
      .insert(schema.serviceConfig)
      .values({ serviceId: service, config: {}, ...owner });
    await fixture.db
      .insert(schema.serviceSecret)
      .values({ serviceId: service, key: "TOKEN", ...sealed, ...owner });
    await fixture.db
      .insert(schema.integrationConfig)
      .values({ integrationId: integration, config: {}, ...owner });
    await fixture.db
      .insert(schema.integrationSecret)
      .values({ integrationId: integration, key: "token", ...sealed, ...owner });
    await fixture.db
      .insert(schema.capabilityBinding)
      .values({ integrationId: integration, capability: "relay", serviceId: service, ...owner });
    await fixture.db
      .insert(schema.extensionSetting)
      .values({ extensionId, key: "relayToken", value: "x", targets: [] });
    await fixture.sql.unsafe(`CREATE SCHEMA "${extensionSchemaName(integration)}"`);
    await fixture.db
      .insert(schema.subjectErasurePending)
      .values({ integrationId: integration, subjectUserId: `${extensionId}-subject` });
    await fixture.db.transaction((tx) =>
      names.claimNames(tx, extensionId, [
        { kind: "integration", name: integration, source: "verified" },
        { kind: "service", name: service, source: "verified" },
      ]),
    );
  };
  const count = async (table: string, extensionId: string) => {
    const [row] = await fixture.sql.unsafe<{ count: number }[]>(
      `SELECT count(*)::int AS count FROM ${table} WHERE owner_extension_id = $1`,
      [extensionId],
    );
    return row?.count ?? -1;
  };
  const schemaExists = async (name: string) =>
    (await fixture.sql`SELECT 1 FROM pg_namespace WHERE nspname = ${name}`).length === 1;

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
    removal = await import("./extension-data-removal");
    names = await import("./extension-name-claims");
  }, 90_000);

  afterAll(async () => {
    vi.doUnmock("../db");
    await fixture?.stop();
  });

  it("leaves no owned row, setting or claim, and does not touch another extension's", async () => {
    await seed("demo-ext");
    await seed("other-ext");
    const purge = async () => {
      const result = await fixture.sql.begin(async (client) =>
        removal.purgeExtensionRows(removal.extensionDataDatabase(client), client, "demo-ext", [
          "demo-ext-int",
        ]),
      );
      for (const finish of result.afterCommit) await finish();
      return result.storedRows;
    };
    expect(await purge()).toBeGreaterThan(0);
    for (const table of [
      "service_config",
      "service_secret",
      "integration_config",
      "integration_secret",
      "capability_binding",
    ]) {
      expect(await count(table, "demo-ext"), table).toBe(0);
      expect(await count(table, "other-ext"), table).toBe(1);
    }
    expect(await names.claimedExtensionIds()).toEqual(["other-ext"]);
    // The removal discharges the erasures owed for the removed data only.
    expect(
      (await fixture.db.select().from(schema.subjectErasurePending)).map(
        (row) => row.integrationId,
      ),
    ).toEqual(["other-ext-int"]);
    expect(await schemaExists(extensionSchemaName("demo-ext-int"))).toBe(false);
    expect(await schemaExists(extensionSchemaName("other-ext-int"))).toBe(true);
    expect(await purge()).toBe(0);
  });
});
