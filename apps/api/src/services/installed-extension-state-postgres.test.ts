import { PLATFORM_VERSION } from "@openmapx/extension-contracts/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installedExtension, installedExtensionComponent } from "../db/installed-extension-schema";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";
import { disabledExtensionIntegrationIds } from "./installed-extension-state";

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("the disabled extension gate", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
  }, 90_000);
  afterAll(async () => {
    await fixture?.stop();
  });

  it("names the integrations of disabled extensions and nothing else", async () => {
    const database = fixture.db as unknown as Parameters<typeof disabledExtensionIntegrationIds>[0];
    expect(await disabledExtensionIntegrationIds(database)).toEqual(new Set());

    await fixture.db.insert(installedExtension).values([
      {
        id: "acme",
        name: "Acme",
        installedVersion: "1.0.0",
        lastOperationId: "tx",
        manifest: { id: "acme", platform: PLATFORM_VERSION },
        enabled: false,
      },
      {
        id: "other",
        name: "Other",
        installedVersion: "1.0.0",
        lastOperationId: "tx",
        manifest: { id: "other", platform: PLATFORM_VERSION },
      },
    ]);
    await fixture.db.insert(installedExtensionComponent).values([
      { extensionId: "acme", kind: "integration", componentId: "acme-places" },
      { extensionId: "acme", kind: "integration", componentId: "acme-weather" },
      { extensionId: "acme", kind: "service", componentId: "acme-tiles" },
      { extensionId: "other", kind: "integration", componentId: "other-places" },
    ]);

    expect(await disabledExtensionIntegrationIds(database)).toEqual(
      new Set(["acme-places", "acme-weather"]),
    );
  });

  it("names the integrations of an enabled extension whose stored manifest this release cannot run", async () => {
    const database = fixture.db as unknown as Parameters<typeof disabledExtensionIntegrationIds>[0];
    await fixture.db.insert(installedExtension).values([
      {
        id: "future",
        name: "Future",
        installedVersion: "1.0.0",
        lastOperationId: "tx",
        manifest: { id: "future", platform: "99.0" },
      },
      {
        id: "current",
        name: "Current",
        installedVersion: "1.0.0",
        lastOperationId: "tx",
        manifest: { id: "current", platform: PLATFORM_VERSION },
      },
    ]);
    await fixture.db.insert(installedExtensionComponent).values([
      { extensionId: "future", kind: "integration", componentId: "future-layer" },
      { extensionId: "current", kind: "integration", componentId: "current-layer" },
    ]);
    const held = await disabledExtensionIntegrationIds(database);
    expect(held.has("future-layer")).toBe(true);
    expect(held.has("current-layer")).toBe(false);
  });
});
