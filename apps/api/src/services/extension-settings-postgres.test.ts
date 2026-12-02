import { randomBytes } from "node:crypto";
import type { services as coreServices } from "@openmapx/core/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedPostgresContainer } from "../test/postgres-fixture";

type ExtensionManifest = coreServices.ExtensionManifest;

const RELAY_TOKEN = 's3cr$t\n"x"';

const manifest = {
  id: "demo-ext",
  name: "Demo",
  version: "1.0.0",
  platform: "1.0",
  services: [{ repo: "https://github.com/example/demo", service: "ingest" }],
  integrations: [{ artifact: "https://example.test/oc.tar.gz", sha256: "a".repeat(64), id: "oc" }],
  config: [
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
      ],
    },
    {
      key: "logLevel",
      default: "info",
      targets: [{ component: "service:ingest", key: "OPENCONDITIONS_LOG_LEVEL" }],
    },
  ],
} as ExtensionManifest;

const dbDescribe = process.env.OPENMAPX_RUN_DATABASE_TESTS === "1" ? describe : describe.skip;

dbDescribe("extension settings on migrated PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createMigratedPostgresContainer>>;
  let settings: typeof import("./extension-settings");
  let secrets: typeof import("./secrets");

  const rawRow = async (extensionId: string, key: string) => {
    const [row] = await fixture.sql<
      {
        value: string | null;
        ciphertext: string;
        iv: string;
        tag: string;
        key_version: number;
        generated: boolean;
        targets: unknown;
      }[]
    >`SELECT value, ciphertext, iv, tag, key_version, generated, targets FROM extension_setting
      WHERE extension_id = ${extensionId} AND key = ${key}`;
    if (!row) throw new Error(`no row ${extensionId}/${key}`);
    return row;
  };
  const readSetting = async (extensionId: string, key: string) => {
    const row = await rawRow(extensionId, key);
    return (
      row.value ??
      secrets.decrypt(
        { ciphertext: row.ciphertext, iv: row.iv, tag: row.tag, keyVersion: row.key_version },
        secrets.secretAad.extensionSetting(extensionId, key),
      )
    );
  };
  const stage = (supplied: Parameters<typeof settings.stageExtensionSettings>[2] = []) =>
    fixture.db.transaction((tx) => settings.stageExtensionSettings(tx, manifest, supplied));

  beforeAll(async () => {
    fixture = await createMigratedPostgresContainer();
    vi.doMock("../db", () => ({ db: fixture.db, sql: fixture.sql }));
    settings = await import("./extension-settings");
    secrets = await import("./secrets");
  }, 90_000);

  afterAll(async () => {
    vi.doUnmock("../db");
    vi.unstubAllEnvs();
    await fixture?.stop();
  });

  beforeEach(async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY_FILE", "");
    vi.stubEnv("OPENMAPX_SECRETS_KEY", randomBytes(32).toString("base64url"));
    await fixture.sql`DELETE FROM extension_setting`;
    await fixture.sql`DELETE FROM integration_secret`;
  });

  it("generates once and never again", async () => {
    expect(await stage()).toEqual(["secretsKey", "logLevel"]);
    const stored = await readSetting("demo-ext", "secretsKey");
    expect(stored).toMatch(/^[a-f0-9]{64}$/);
    expect((await rawRow("demo-ext", "secretsKey")).generated).toBe(true);
    expect(await stage()).toEqual([]);
    expect(await readSetting("demo-ext", "secretsKey")).toBe(stored);
  });

  it("resumes an interrupted install with the value its first attempt generated", async () => {
    // The first attempt committed its settings, then the job stopped before
    // the services started; the resumed job stages the same manifest again.
    await stage();
    const first = await readSetting("demo-ext", "secretsKey");
    await expect(
      fixture.db.transaction(async (tx) => {
        await settings.stageExtensionSettings(tx, manifest, []);
        throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect(await stage(settings.sealExtensionSettings(manifest, { instanceId: "a" }))).toEqual([
      "instanceId",
    ]);
    expect(await readSetting("demo-ext", "secretsKey")).toBe(first);
  });

  it("stores a secret encrypted and bound to its row", async () => {
    await stage(settings.sealExtensionSettings(manifest, { relayToken: RELAY_TOKEN }));
    const row = await rawRow("demo-ext", "relayToken");
    expect(row.value).toBeNull();
    expect(row.ciphertext).not.toContain("s3cr");
    expect(Buffer.from(row.ciphertext, "base64").toString("utf8")).not.toContain("s3cr");
    const sealed = { ciphertext: row.ciphertext, iv: row.iv, tag: row.tag, keyVersion: 1 };
    expect(() =>
      secrets.decrypt(sealed, secrets.secretAad.extensionSetting("other-ext", "relayToken")),
    ).toThrow();
    expect(await readSetting("demo-ext", "relayToken")).toBe(RELAY_TOKEN);
  });

  it("refuses a sealed value that belongs to another row", async () => {
    const foreign = secrets.encrypt(
      RELAY_TOKEN,
      secrets.secretAad.extensionSetting("other-ext", "relayToken"),
    );
    await expect(stage([{ key: "relayToken", sealed: foreign }])).rejects.toThrow();
  });

  it("keeps a stored value on a later stage and replaces it only with a supplied one", async () => {
    await stage(settings.sealExtensionSettings(manifest, { instanceId: "maps.example.org" }));
    await stage();
    expect(await readSetting("demo-ext", "instanceId")).toBe("maps.example.org");
    await stage(settings.sealExtensionSettings(manifest, { instanceId: "other.example.org" }));
    expect(await readSetting("demo-ext", "instanceId")).toBe("other.example.org");
    await expect(stage([{ key: "secretsKey", value: "chosen" }])).rejects.toThrow(/generated/);
  });

  it("returns the managed value to an integration before its vault row", async () => {
    await secrets.setSecret("oc", "relayToken", "vault-value");
    expect(await secrets.getSecret("oc", "relayToken")).toBe("vault-value");
    await stage(settings.sealExtensionSettings(manifest, { relayToken: RELAY_TOKEN }));
    expect(await secrets.getSecret("oc", "relayToken")).toBe(RELAY_TOKEN);
    expect(await settings.managedIntegrationSecret("oc", "other")).toBeNull();
  });

  it("names the extension setting that manages a component key", async () => {
    await stage(settings.sealExtensionSettings(manifest, { relayToken: RELAY_TOKEN }));
    expect(
      await settings.managedSettingFor(
        "service:ingest",
        "OPENCONDITIONS_RELAY_TOKEN",
        fixture.db as never,
      ),
    ).toEqual({ extensionId: "demo-ext", key: "relayToken" });
    expect(
      await settings.managedSettingFor("service:ingest", "PORT", fixture.db as never),
    ).toBeNull();
  });

  it("drops, reseals and stops projecting stored settings when an update changes their entries", async () => {
    const entries = manifest.config ?? [];
    const before = {
      ...manifest,
      config: [
        ...entries,
        {
          key: "legacyHost",
          targets: [{ component: "service:ingest", key: "OPENCONDITIONS_LEGACY_HOST" }],
        },
      ],
    } as ExtensionManifest;
    const after = {
      ...manifest,
      version: "2.0.0",
      config: entries.map((entry) =>
        entry.key === "instanceId"
          ? { ...entry, secret: true }
          : entry.key === "relayToken"
            ? { key: entry.key, targets: entry.targets }
            : entry,
      ),
    } as ExtensionManifest;
    const install = (installed: ExtensionManifest) => fixture.sql`
      INSERT INTO installed_extension (id, name, installed_version, manifest)
      VALUES (${installed.id}, ${installed.name}, ${installed.version}, ${JSON.stringify(installed)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET manifest = EXCLUDED.manifest,
        installed_version = EXCLUDED.installed_version`;
    await fixture.sql`DELETE FROM installed_extension`;
    await install(before);
    await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(
        tx,
        before,
        settings.sealExtensionSettings(before, {
          instanceId: "maps.example.org",
          relayToken: RELAY_TOKEN,
          legacyHost: "old.example.org",
        }),
      ),
    );
    expect(
      await settings.managedSettingFor(
        "service:ingest",
        "OPENCONDITIONS_LEGACY_HOST",
        fixture.db as never,
      ),
    ).toEqual({ extensionId: "demo-ext", key: "legacyHost" });
    const relaySealed = await rawRow("demo-ext", "relayToken");

    // The update's bookkeeping has replaced the manifest; until its rows are
    // staged, nothing it no longer declares, or stores in the wrong form, reaches a component.
    await install(after);
    expect(
      (await settings.listExtensionSettingRows(fixture.db as never)).map((row) => row.key).sort(),
    ).toEqual(["logLevel", "secretsKey"]);
    expect(
      await settings.managedSettingFor(
        "service:ingest",
        "OPENCONDITIONS_LEGACY_HOST",
        fixture.db as never,
      ),
    ).toBeNull();
    expect(await secrets.getSecret("oc", "relayToken")).toBeNull();

    await fixture.db.transaction((tx) => settings.stageExtensionSettings(tx, after, []));
    expect(
      (await fixture.sql`SELECT key FROM extension_setting WHERE key = 'legacyHost'`).length,
    ).toBe(0);
    const instance = await rawRow("demo-ext", "instanceId");
    expect(instance.value).toBeNull();
    expect(await readSetting("demo-ext", "instanceId")).toBe("maps.example.org");
    // A secret that is no longer secret is not opened into clear storage.
    expect(await rawRow("demo-ext", "relayToken")).toMatchObject({
      value: null,
      ciphertext: relaySealed.ciphertext,
    });
    expect(
      (await settings.listExtensionSettingRows(fixture.db as never)).map((row) => row.key).sort(),
    ).toEqual(["instanceId", "logLevel", "secretsKey"]);

    // Entering it again stores it in the entry's form and projects it.
    await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(
        tx,
        after,
        settings.sealExtensionSettings(after, { relayToken: "now-plain" }),
      ),
    );
    expect(await rawRow("demo-ext", "relayToken")).toMatchObject({
      value: "now-plain",
      ciphertext: null,
    });
    await fixture.sql`DELETE FROM installed_extension`;
  });

  it("keeps a generated value an update drops, and gives it back when a later version declares it again", async () => {
    await stage();
    const generated = await readSetting("demo-ext", "secretsKey");
    const without = {
      ...manifest,
      version: "2.0.0",
      config: (manifest.config ?? []).filter((entry) => entry.key !== "secretsKey"),
    } as ExtensionManifest;
    await fixture.db.transaction((tx) => settings.stageExtensionSettings(tx, without, []));
    expect((await rawRow("demo-ext", "secretsKey")).generated).toBe(true);
    await fixture.db.transaction((tx) => settings.stageExtensionSettings(tx, manifest, []));
    expect(await readSetting("demo-ext", "secretsKey")).toBe(generated);
  });

  it("only adds while an install has not reached its commit point", async () => {
    await stage(settings.sealExtensionSettings(manifest, { instanceId: "maps.example.org" }));
    const next = {
      ...manifest,
      version: "2.0.0",
      config: [
        ...(manifest.config ?? [])
          .filter((entry) => entry.key !== "logLevel")
          .map((entry) => (entry.key === "instanceId" ? { ...entry, secret: true } : entry)),
        {
          key: "regionName",
          default: "eu",
          targets: [{ component: "service:ingest", key: "OPENCONDITIONS_REGION" }],
        },
      ],
    } as ExtensionManifest;
    const inserted = await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(tx, next, [], { reconcile: false }),
    );
    expect(inserted).toEqual(["regionName"]);
    // The installed version's rows stay as they were: nothing dropped, nothing resealed.
    expect(await rawRow("demo-ext", "logLevel")).toBeDefined();
    expect((await rawRow("demo-ext", "instanceId")).value).toBe("maps.example.org");
  });

  it("deletes the named settings, every setting when none are named, and none for an empty list", async () => {
    await stage(settings.sealExtensionSettings(manifest, { instanceId: "x", relayToken: "y" }));
    await fixture.db.transaction((tx) => settings.deleteExtensionSettings(tx, "demo-ext", []));
    expect(await fixture.sql`SELECT key FROM extension_setting`).toHaveLength(4);
    await fixture.db.transaction((tx) =>
      settings.deleteExtensionSettings(tx, "demo-ext", ["instanceId"]),
    );
    expect(await fixture.sql`SELECT key FROM extension_setting`).toHaveLength(3);
    await fixture.db.transaction((tx) => settings.deleteExtensionSettings(tx, "demo-ext"));
    expect(await fixture.sql`SELECT key FROM extension_setting`).toHaveLength(0);
  });
});
