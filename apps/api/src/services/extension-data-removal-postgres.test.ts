import { extensionSchemaName } from "@openmapx/core/component-id";
import type { OpsOperation } from "@openmapx/core/ops";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "../db/schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";
import type { JobContext } from "./job-runner";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

const agent = vi.hoisted(() => ({ operations: [] as OpsOperation[] }));

dbDescribe("removing an extension's data on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  let removal: typeof import("./extension-data-removal");
  let names: typeof import("./extension-name-claims");
  const ctx = { jobId: "job-1", signal: new AbortController().signal } as unknown as JobContext;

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
    vi.doMock("./admin-job-ops", () => ({
      executeAdminJobOperation: async (_ctx: unknown, operation: OpsOperation) => {
        agent.operations.push(operation);
        if (operation.kind === "extensionVolumes.remove")
          return { removed: [], inUse: [], platformOwned: [] };
        if (operation.kind === "extensionNetworks.remove") return { removed: [], inUse: [] };
        return { removedRoles: [], removedSchemas: [], refused: [] };
      },
    }));
    vi.doMock("./community-service-inventory", () => ({
      readCommunityServices: async () => ({
        repositories: [],
        services: [],
        incompatible: [],
        problems: [],
      }),
    }));
    vi.doMock("../utils/docker-compose", () => ({
      dockerComposePs: async () => [{ service: "postgis", state: "running" }],
    }));
    removal = await import("./extension-data-removal");
    names = await import("./extension-name-claims");
  }, 90_000);

  afterAll(async () => {
    vi.doUnmock("../db");
    vi.doUnmock("./admin-job-ops");
    vi.doUnmock("./community-service-inventory");
    vi.doUnmock("../utils/docker-compose");
    await fixture?.stop();
  });

  it("leaves no owned row, setting or claim, and does not touch another extension's", async () => {
    await seed("demo-ext");
    await seed("other-ext");
    const result = await removal.removeExtensionData(ctx, "demo-ext");
    expect(result.removed).toEqual([
      "integration data demo-ext-int",
      "settings and stored configuration",
    ]);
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
    // A removal run again, as a resumed job does, finds nothing left and completes.
    await expect(removal.removeExtensionData(ctx, "demo-ext")).resolves.toEqual({
      removed: ["settings and stored configuration"],
    });
  });

  it("refuses an extension whose bookkeeping row is still there, and removes nothing", async () => {
    await seed("kept-ext");
    await fixture.db
      .insert(schema.installedExtension)
      .values({ id: "kept-ext", name: "Kept", installedVersion: "1.0.0" });
    agent.operations.length = 0;
    await expect(removal.removeExtensionData(ctx, "kept-ext")).rejects.toThrow(
      'Extension "kept-ext" is installed; its data is removed by uninstalling it',
    );
    expect(agent.operations).toEqual([]);
    expect(await count("service_secret", "kept-ext")).toBe(1);
    expect(await names.claimedExtensionIds()).toContain("kept-ext");
  });
});
