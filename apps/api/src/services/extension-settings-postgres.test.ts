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
    const sealed = secrets.encrypt(
      "vault-value",
      secrets.secretAad.integrationSecret("oc", "relayToken"),
    );
    await fixture.sql`INSERT INTO integration_secret(integration_id, key, ciphertext, iv, tag, key_version) VALUES ('oc', 'relayToken', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
    expect(await secrets.getSecret("oc", "relayToken")).toBe("vault-value");
    await stage(settings.sealExtensionSettings(manifest, { relayToken: RELAY_TOKEN }));
    expect(await secrets.getSecret("oc", "relayToken")).toBe(RELAY_TOKEN);
    expect(await settings.managedIntegrationSecret("oc", "other")).toBeNull();
  });

  it('leaves optional (default "") entries unstored when unset and clears them when emptied', async () => {
    const withOptional = {
      ...manifest,
      config: [
        ...(manifest.config ?? []),
        {
          key: "crowdLicense",
          default: "",
          targets: [{ component: "service:ingest", key: "CROWD_LICENSE" }],
        },
      ],
    } as ExtensionManifest;
    const inserted = await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(tx, withOptional, []),
    );
    expect(inserted).toEqual(["secretsKey", "logLevel"]);
    expect(
      await fixture.sql`SELECT key FROM extension_setting WHERE key = 'crowdLicense'`,
    ).toHaveLength(0);

    await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(
        tx,
        withOptional,
        settings.sealExtensionSettings(withOptional, { crowdLicense: "CC-BY-4.0" }),
      ),
    );
    expect(await readSetting("demo-ext", "crowdLicense")).toBe("CC-BY-4.0");

    await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(tx, withOptional, [{ key: "crowdLicense", value: "" }]),
    );
    expect(
      await fixture.sql`SELECT key FROM extension_setting WHERE key = 'crowdLicense'`,
    ).toHaveLength(0);

    await settings.saveExtensionSettings(
      withOptional,
      settings.sealExtensionSettings(withOptional, {
        logLevel: "debug",
        crowdLicense: "CC-BY-4.0",
      }),
    );
    await settings.saveExtensionSettings(withOptional, [], ["logLevel", "crowdLicense"]);
    expect(await readSetting("demo-ext", "logLevel")).toBe("info");
    expect(
      await fixture.sql`SELECT key FROM extension_setting WHERE key = 'crowdLicense'`,
    ).toHaveLength(0);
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
      INSERT INTO installed_extension (last_operation_id, id, name, installed_version, manifest) VALUES ('tx', ${installed.id}, ${installed.name}, ${installed.version}, ${JSON.stringify(installed)}::jsonb)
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

  it("refuses and returns a key on the installed manifest's targets before the rows are staged again", async () => {
    const serviceOnly = {
      ...manifest,
      config: (manifest.config ?? []).map((entry) =>
        entry.key === "relayToken"
          ? {
              ...entry,
              targets: [{ component: "service:ingest", key: "OPENCONDITIONS_RELAY_TOKEN" }],
            }
          : entry,
      ),
    } as ExtensionManifest;
    const install = (installed: ExtensionManifest) => fixture.sql`
      INSERT INTO installed_extension (last_operation_id, id, name, installed_version, manifest) VALUES ('tx', ${installed.id}, ${installed.name}, ${installed.version}, ${JSON.stringify(installed)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET manifest = EXCLUDED.manifest`;
    await fixture.sql`DELETE FROM installed_extension`;
    await install(serviceOnly);
    await fixture.db.transaction((tx) =>
      settings.stageExtensionSettings(
        tx,
        serviceOnly,
        settings.sealExtensionSettings(serviceOnly, { relayToken: RELAY_TOKEN }),
      ),
    );
    expect(
      await settings.managedSettingFor("integration:oc", "relayToken", fixture.db as never),
    ).toBeNull();
    expect(await secrets.getSecret("oc", "relayToken")).toBeNull();

    // An update adds the integration target; its rows still carry the old targets.
    await install(manifest);
    expect((await rawRow("demo-ext", "relayToken")).targets).toEqual(
      serviceOnly.config?.find((entry) => entry.key === "relayToken")?.targets,
    );
    expect(
      await settings.managedSettingFor("integration:oc", "relayToken", fixture.db as never),
    ).toEqual({ extensionId: "demo-ext", key: "relayToken" });
    expect(await secrets.getSecret("oc", "relayToken")).toBe(RELAY_TOKEN);
    await fixture.sql`DELETE FROM installed_extension`;
  });

  describe("two settings requests with one Idempotency-Key at the same time", () => {
    const ACTOR = "settings-request-admin";
    const session = {
      user: { id: ACTOR, role: "admin", name: "Admin", email: "admin@settings.test" },
      session: { id: "settings-request-session", userId: ACTOR },
    };
    const routeManifest = {
      ...manifest,
      config: [
        ...(manifest.config ?? []).filter((c) => c.key !== "instanceId"),
        { key: "instanceId", targets: [{ component: "integration:oc", key: "instanceId" }] },
        { key: "cap", secret: true, targets: [{ capability: "road-conditions-feed" }] },
      ],
    };
    const lookupReload = vi.fn();
    const enqueue = vi.fn();
    const integrationConfigRefusal = vi
      .fn<typeof import("../integration-host").integrationConfigRefusal>()
      .mockResolvedValue(null);
    let app: import("fastify").FastifyInstance;

    beforeAll(async () => {
      vi.doMock("../utils/require-admin", () => ({
        requireAdmin: vi.fn().mockResolvedValue(session),
        getAdminSession: vi.fn().mockReturnValue(session),
        tryAdminSession: vi.fn().mockResolvedValue(session),
      }));
      vi.doMock("../utils/rate-limit", () => ({}));
      vi.doMock("@openmapx/core/server", async (orig) => {
        const actual = await orig<typeof import("@openmapx/core/server")>();
        return {
          ...actual,
          services: {
            ...actual.services,
            readExtensionRecord: () => ({ next: { manifest: routeManifest, state: "enabled" } }),
          },
        };
      });
      vi.doMock("./job-runner", async (orig) => {
        const { jobRunner } = await orig<typeof import("./job-runner")>();
        enqueue.mockImplementation(jobRunner.enqueue.bind(jobRunner));
        return { jobRunner: { enqueue, wake: vi.fn() } };
      });
      vi.doMock("./extension-settings-request", async (orig) => {
        const actual = await orig<typeof import("./extension-settings-request")>();
        lookupReload.mockImplementation(actual.findExtensionSettingsReload);
        return { ...actual, findExtensionSettingsReload: lookupReload };
      });
      vi.doMock("../integration-host", () => ({
        integrationConfigRefusal,
        getAllIntegrations: () => [
          {
            id: "oc",
            manifest: {
              configSchema: { type: "object", properties: { instanceId: { type: "string" } } },
            },
          },
        ],
      }));
      const ingest = {
        enabled: true,
        isBuiltIn: false,
        extension: { id: manifest.id, approvedGrants: [] },
        manifest: {
          id: "ingest",
          container: {},
          configSchema: {
            type: "object",
            properties: {
              OPENCONDITIONS_SECRETS_KEY: { type: "string", "x-openmapx-secret": true },
              OPENCONDITIONS_INSTANCE_ID: { type: "string" },
              OPENCONDITIONS_RELAY_TOKEN: { type: "string", "x-openmapx-secret": true },
              OPENCONDITIONS_LOG_LEVEL: { type: "string" },
            },
          },
        },
      };
      vi.doMock("./service-registry", () => ({
        getServiceRegistry: () => ({
          get: (id: string) => (id === ingest.manifest.id ? ingest : null),
          list: () => [ingest],
        }),
      }));
      const Fastify = (await import("fastify")).default;
      const { adminExtensionsRoute } = await import("../routes/admin-extensions");
      app = Fastify({ logger: false });
      await app.register(adminExtensionsRoute);
      await app.ready();
    }, 90_000);

    afterAll(async () => {
      await app?.close();
      for (const path of [
        "../utils/require-admin",
        "../utils/rate-limit",
        "./job-runner",
        "./extension-settings-request",
        "@openmapx/core/server",
        "../integration-host",
        "./service-registry",
      ])
        vi.doUnmock(path);
    });

    beforeEach(async () => {
      integrationConfigRefusal.mockClear();
      enqueue.mockClear();
      await fixture.sql`DELETE FROM admin_job`;
      lookupReload.mockClear();
      await fixture.sql`DELETE FROM admin_audit_log`;
      await fixture.sql`DELETE FROM installed_extension`;
      await fixture.sql`DELETE FROM "user" WHERE id = ${ACTOR}`;
      await fixture.sql`INSERT INTO "user" (id, name, email) VALUES (${ACTOR}, 'Admin', 'admin@settings.test')`;
      await fixture.sql`
        INSERT INTO installed_extension (last_operation_id, id, name, installed_version, manifest) VALUES ('tx', ${manifest.id}, ${manifest.name}, ${manifest.version}, ${JSON.stringify(routeManifest)}::jsonb)`;
    });

    const put = (instanceId: string) =>
      app.inject({
        method: "PUT",
        url: `/admin/extensions/${manifest.id}/settings`,
        headers: { "idempotency-key": "settings-request-race-0001" },
        payload: { values: { instanceId } },
      });

    /**
     * Holds the first request after its first lookup, before it stores
     * anything, until `release` is called: the window two requests race in.
     */
    function holdFirstLookup() {
      let release = () => {};
      let reached = () => {};
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const actual = lookupReload.getMockImplementation();
      lookupReload.mockImplementationOnce(async (...args: unknown[]) => {
        const found = await actual?.(...args);
        reached();
        await gate;
        return found;
      });
      return { entered, release };
    }
    const auditRows = () =>
      fixture.sql`SELECT details FROM admin_audit_log WHERE action = 'extension.settings.update'`;
    const storedRows = () =>
      fixture.sql`SELECT key FROM extension_setting WHERE key = 'instanceId'`;

    it.each(["logLevel", "relayToken", "cap"])(
      "refuses a request containing host-owned %s before editing any value",
      async (key) => {
        const response = await app.inject({
          method: "PUT",
          url: `/admin/extensions/${manifest.id}/settings`,
          headers: { "idempotency-key": "settings-request-host-0001" },
          payload: { values: { instanceId: "unchanged", [key]: "refused" } },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toContain("openmapx ext settings demo-ext");
        expect(await storedRows()).toHaveLength(0);
        expect(await auditRows()).toHaveLength(0);
        expect(enqueue).not.toHaveBeenCalled();
      },
    );

    it("lets the second wait, then refuses it with 409 when its values differ", async () => {
      const { entered, release } = holdFirstLookup();
      const first = put("first.example.org");
      await entered;
      const second = put("second.example.org");
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Neither has stored or audited: the second waits for the first's key.
      expect(await storedRows()).toHaveLength(0);
      expect(await auditRows()).toHaveLength(0);
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a.statusCode).toBe(202);
      expect(b.statusCode).toBe(409);
      expect(b.json().code).toBe("IDEMPOTENCY_KEY_REUSED");
      expect(integrationConfigRefusal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "oc" }),
        { instanceId: "first.example.org" },
        manifest.id,
      );
      expect(await readSetting(manifest.id, "instanceId")).toBe("first.example.org");
      expect(await auditRows()).toHaveLength(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it("stores and audits a double submission with the same values once", async () => {
      const { entered, release } = holdFirstLookup();
      const first = put("same.example.org");
      await entered;
      const second = put("same.example.org");
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      const [a, b] = await Promise.all([first, second]);
      expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
      expect(b.json()).toEqual(a.json());
      expect(integrationConfigRefusal).toHaveBeenCalledTimes(1);
      expect(await auditRows()).toHaveLength(1);
    });

    it("completes more simultaneous requests than the pool has connections", async () => {
      // The fixture's pool has four connections. Each request holds one for
      // its lock and must need no second one while it waits or works.
      const { entered, release } = holdFirstLookup();
      const first = put("pool.example.org");
      await entered;
      const waiting = Array.from({ length: 4 }, () => put("pool.example.org"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      const answers = await Promise.all([first, ...waiting]);
      expect(answers.map((answer) => answer.statusCode)).toEqual([202, 202, 202, 202, 202]);
      expect(await auditRows()).toHaveLength(1);
      expect(await fixture.sql`SELECT 1 AS ok`).toEqual([{ ok: 1 }]);
    }, 30_000);

    it("refuses a request that waits too long for an earlier one with its key", async () => {
      const { entered, release } = holdFirstLookup();
      const first = put("slow.example.org");
      await entered;
      const second = await put("slow.example.org");
      release();
      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBeUndefined();
      expect(second.json().error).toMatch(/still being stored/);
      expect((await first).statusCode).toBe(202);
    }, 30_000);

    it("rereads the manifest after the host releases the extension lock", async () => {
      const { lockExtension } = await import("./extension-host-lock");
      let pending: ReturnType<typeof put> | undefined;
      await fixture.db.transaction(async (tx) => {
        await lockExtension(tx, manifest.id);
        pending = put("stale.example.org");
        await new Promise((resolve) => setTimeout(resolve, 200));
        const { sql } = await import("drizzle-orm");
        await tx.execute(sql`DELETE FROM installed_extension WHERE id = ${manifest.id}`);
      });
      expect((await pending)?.statusCode).toBe(404);
      expect(await storedRows()).toHaveLength(0);
      expect(await auditRows()).toHaveLength(0);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });
});
