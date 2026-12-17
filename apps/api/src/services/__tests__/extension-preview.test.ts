import type { services as coreServices } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  services: new Map<string, Record<string, unknown>>(),
  registered: [] as Array<{
    manifest: Record<string, unknown>;
    isBuiltIn: boolean;
    enabled: boolean;
    extension?: { id: string; approvedGrants: string[] };
  }>,
  components: [] as Array<{ kind: string; componentId: string }>,
  installed: null as Record<string, unknown> | null,
  installedIntegrations: new Map<string, Record<string, unknown>>(),
  archives: new Map<string, Record<string, unknown>>(),
  storedKeys: [] as string[],
  sealedKeys: [] as string[],
  claimRefusal: null as string | null,
  /** Service names other extensions claim: their data may outlive their installation. */
  foreignServiceClaims: [] as Array<{ name: string; extensionId: string }>,
  missingHostPaths: [] as string[] | null,
}));

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../extension-state", () => ({
  installedExtensionRecord: async () =>
    state.components.length ? { components: state.components, enabled: true } : null,
}));
vi.mock("../extension-store", () => ({
  getKillSwitch: async () => ({ removed: new Map(), critical: new Map(), stale: false }),
}));
vi.mock("../extension-component-ownership", () => ({
  assertComponentOwnership: async () => undefined,
}));
vi.mock("../../integration-host", () => ({
  getIntegration: (id: string) => {
    const manifest = state.installedIntegrations.get(id);
    return manifest ? { id, manifest } : undefined;
  },
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => state.registered,
    get: (id: string) => state.registered.find((service) => service.manifest.id === id),
  }),
}));
vi.mock("../extension-settings", async (actual) => ({
  ...(await actual<typeof import("../extension-settings")>()),
  installedExtensionManifest: async () => state.installed,
  readExtensionSettingRows: async () =>
    state.storedKeys.map((key) => ({
      key,
      ciphertext: state.sealedKeys.includes(key) ? "sealed" : null,
    })),
}));
vi.mock("../extension-name-claims", async (actual) => ({
  ...(await actual<typeof import("../extension-name-claims")>()),
  assertNoForeignConfigurationRows: async () => undefined,
  serviceClaimsOfOtherExtensions: async () => state.foreignServiceClaims,
  assertNamesClaimable: async () => {
    if (state.claimRefusal) {
      const { ExtensionPreflightError } = await import("../extension-errors");
      throw new ExtensionPreflightError(state.claimRefusal);
    }
  },
}));

async function previewExtensionInstall(
  input: import("../extension-preview").InstallExtensionOptions,
) {
  const review = await import("../extension-preview");
  const options = {
    ...review.normalizedInstallOptions(input),
    catalogChangelog: input.catalogChangelog,
  };
  const { manifest } = options;
  await review.preflightExtensionInstall(options);
  await review.assertNotRevoked(manifest.id, manifest.version);
  const inspections = new Map(
    (manifest.services ?? []).map(({ repo }) => [
      repo,
      { missingHostPaths: state.missingHostPaths },
    ]),
  );
  const inspected = new Map(
    (manifest.services ?? []).map(({ service, optional }) => [
      service,
      {
        manifest: state.services.get(
          service,
        ) as unknown as import("@openmapx/core/server").services.ServiceManifest,
        commit: "d".repeat(40),
        optional: optional === true,
      },
    ]),
  );
  const integrations = new Map(
    (manifest.integrations ?? []).map(({ id, sha256 }) => {
      const archive = state.archives.get(id);
      return [
        id,
        {
          id,
          sha256,
          backend: !!archive?.backend,
          web: !!archive?.frontend,
          configSchema: archive?.configSchema as Record<string, unknown>,
        },
      ];
    }),
  );
  return review.reviewExtensionInstall(
    options,
    inspections,
    integrations,
    await review.readReviewState(manifest),
    inspected,
  );
}

const REPO = "https://github.com/example/demo.git";
const DIGEST = `sha256:${"b".repeat(64)}`;

function demoService(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "demo",
    name: "Demo",
    version: "1.0.0",
    quality: "community",
    container: {
      image: "registry.example.test/demo",
      tag: "1.0.0",
      digest: DIGEST,
      expose: [8080],
    },
    configSchema: {
      properties: { DEMO_INSTANCE_ID: { type: "string" } },
      required: ["DEMO_INSTANCE_ID"],
    },
    requests: {
      platformServices: ["postgis"],
      reachableByPlatform: true,
      database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
    },
    ...overrides,
  };
}

function manifest(
  overrides: Partial<coreServices.ExtensionManifest> = {},
): coreServices.ExtensionManifest {
  return {
    id: "demo-ext",
    name: "Demo extension",
    version: "1.0.0",
    platform: "1.0",
    services: [{ repo: REPO, service: "demo" }],
    config: [
      {
        key: "instanceId",
        targets: [{ component: "service:demo", key: "DEMO_INSTANCE_ID" }],
      },
    ],
    ...overrides,
  } as coreServices.ExtensionManifest;
}

const options = () => ({ manifest: manifest(), sourceTrust: "community" as const });

function registered(id: string, extension: { approvedGrants: string[] }, service = demoService()) {
  state.registered.push({
    manifest: { ...service, id },
    isBuiltIn: false,
    enabled: true,
    extension: { id: "demo-ext", ...extension },
  });
  state.installed = manifest();
  state.storedKeys = ["instanceId"];
}

afterEach(() => {
  state.services = new Map([["demo", demoService()]]);
  state.registered = [];
  state.installed = null;
  state.components = [];
  state.installedIntegrations = new Map();
  state.archives = new Map();
  state.storedKeys = [];
  state.sealedKeys = [];
  state.claimRefusal = null;
  state.foreignServiceClaims = [];
  state.missingHostPaths = [];
});
state.services = new Map([["demo", demoService()]]);

describe("previewExtensionInstall", () => {
  it.each([
    ["generated on", false, true, "service", "service"],
    ["generated off", true, false, "service", "service"],
    ["to host", false, false, "integration", "service"],
    ["to Admin", false, false, "service", "integration"],
    ["rotated", false, true, "integration", "mixed"],
    ["unset", false, true, "integration", "mixed"],
  ] as const)(
    "refuses the setting change %s during API review",
    async (history, was, now, from, to) => {
      const token = { type: "string", "x-openmapx-secret": true };
      state.services.set("demo", demoService({ configSchema: { properties: { TOKEN: token } } }));
      state.archives.set("demo-int", { id: "demo-int", configSchema: { properties: { token } } });
      const build = (generated: boolean, owner: string) =>
        manifest({
          integrations: [
            {
              id: "demo-int",
              artifact: "https://example.test/demo-int.tar.gz",
              sha256: "c".repeat(64),
            },
          ],
          config: [
            {
              key: "token",
              secret: true,
              generated,
              targets: [
                ...(owner !== "integration" ? [{ component: "service:demo", key: "TOKEN" }] : []),
                ...(owner !== "service"
                  ? [{ component: "integration:demo-int", key: "token" }]
                  : []),
              ],
            },
          ],
        });
      state.installed = build(was, from);
      if (history === "rotated") state.storedKeys = state.sealedKeys = ["token"];
      const review = await previewExtensionInstall({ ...options(), manifest: build(now, to) });
      expect(review.confirmation).toBeNull();
      expect(review.problems).toContainEqual(
        expect.stringMatching(/introduce a new key.*read both keys in a transition release/),
      );
    },
  );
  it("allows another service field for the same host key", async () => {
    state.installed = manifest({
      config: [{ key: "instanceId", targets: [{ component: "service:demo", key: "OLD" }] }],
    });
    expect((await previewExtensionInstall(options())).confirmation).toBeTruthy();
  });

  it("binds local bytes to the same confirmation as the review and refuses stale identity", async () => {
    const { services } = await import("@openmapx/core/server");
    const { reviewExtensionInstallRequest, normalizedInstallOptions } = await import(
      "../extension-preview"
    );
    const opts = normalizedInstallOptions(options());
    const raw = demoService({
      platform: "1.0",
      configSchema: { type: "object", ...(demoService().configSchema as object) },
      container: { ...(demoService().container as object), memory: "256m" },
    });
    expect(services.communityServiceManifestProblems(raw)).toEqual([]);
    state.services.set("demo", raw);
    const job = await previewExtensionInstall(opts);
    const local = {
      identity: services.extensionReviewIdentity(opts),
      repositories: [
        {
          url: opts.manifest.services?.[0]?.repo ?? REPO,
          commit: "d".repeat(40),
          missingHostPaths: [],
          services: [{ path: "demo", manifest: raw }],
        },
      ],
      integrations: [],
    };
    const review = await reviewExtensionInstallRequest(opts, local);
    expect(review.preview.confirmation).toMatch(/^[a-f0-9]{64}$/);
    expect(review.preview.confirmation).toBe(job.confirmation);
    await expect(
      reviewExtensionInstallRequest(
        { ...opts, sourceUrl: "https://other.example/extension.json" },
        local,
      ),
    ).rejects.toThrow("do not match");
  });
  it("describes grants, code and settings and binds them into the confirmation", async () => {
    const preview = await previewExtensionInstall(options());
    expect(preview.services[0]?.grants.map((grant) => grant.id)).toEqual([
      "database-role:demo_writer",
      "platform-service:postgis",
      "reachable-by-platform",
    ]);
    expect(preview.services[0]?.optional).toBe(false);
    expect(preview.services[0]?.imageDigest).toBe(DIGEST);
    expect(preview.code).toEqual({ backend: false, web: false });
    expect(preview.settings).toContainEqual({
      key: "instanceId",
      secret: false,
      generated: false,
      required: true,
      hasValue: false,
      targets: [{ component: "service:demo", key: "DEMO_INSTANCE_ID" }],
    });
    expect(preview.changes).toBeNull();
    expect(preview.problems).toEqual([]);
    expect(preview.confirmation).toMatch(/^[a-f0-9]{64}$/);

    state.services.set(
      "demo",
      demoService({
        container: { ...(demoService().container as object), privileged: true },
      }),
    );
    expect((await previewExtensionInstall(options())).confirmation).not.toBe(preview.confirmation);
    state.services.set("demo", demoService());
    state.services.set("demo-heavy", {
      ...demoService({ requests: undefined, configSchema: undefined }),
      id: "demo-heavy",
    });
    const withHeavy = (optional: boolean) =>
      previewExtensionInstall({
        manifest: manifest({
          services: [
            { repo: REPO, service: "demo" },
            { repo: REPO, service: "demo-heavy", optional },
          ],
        }),
        sourceTrust: "community",
      });
    const required = await withHeavy(false);
    const optional = await withHeavy(true);
    expect(optional.services.find((service) => service.id === "demo-heavy")?.optional).toBe(true);
    expect(optional.confirmation).not.toBe(required.confirmation);
  });

  it("shows the manifest's changelog, else the catalogue entry's, outside the confirmation", async () => {
    const fromEntry = "https://example.test/catalogue/changelog";
    const fromManifest = "https://example.test/manifest/changelog";
    const without = await previewExtensionInstall(options());
    expect(without.changelog).toBeNull();
    const fallback = await previewExtensionInstall({ ...options(), catalogChangelog: fromEntry });
    expect(fallback.changelog).toBe(fromEntry);
    expect(fallback.confirmation).toBe(without.confirmation);
    const preferred = await previewExtensionInstall({
      manifest: manifest({ changelog: fromManifest }),
      sourceTrust: "community",
      catalogChangelog: fromEntry,
    });
    expect(preferred.changelog).toBe(fromManifest);
  });

  it("does not let what the instance has stored change the confirmation", async () => {
    const first = await previewExtensionInstall(options());
    state.storedKeys = ["instanceId"];
    const second = await previewExtensionInstall(options());
    expect(second.settings[0]?.hasValue).toBe(true);
    expect(second.confirmation).toBe(first.confirmation);
  });

  it("lists what an update adds, against the grants the registry reports", async () => {
    registered("demo", { approvedGrants: ["platform-service:postgis", "reachable-by-platform"] });
    expect((await previewExtensionInstall(options())).changes).toEqual({
      grants: [{ serviceId: "demo", added: ["database-role:demo_writer"], removed: [] }],
      addedHostPorts: [],
      addedRequiredSettings: [],
      addedIntegrations: [],
      addedCode: { backend: false, web: false },
      trustChange: null,
      reviewRequired: true,
    });
  });

  describe("an update that adds code or changes trust", () => {
    const allGrants = {
      approvedGrants: [
        "database-role:demo_writer",
        "platform-service:postgis",
        "reachable-by-platform",
      ],
    };
    const integration = {
      artifact: "https://example.test/demo-int.tar.gz",
      id: "demo-int",
      sha256: "a".repeat(64),
    };

    it.each(["service", "integration"])(
      "refuses an update dropping an installed %s",
      async (kind) => {
        // Ownership survives even when the stored manifest cannot be parsed.
        state.components = [{ kind, componentId: "old" }];
        await expect(previewExtensionInstall(options())).rejects.toThrow(
          /uninstall .*then install/i,
        );
      },
    );

    it("needs a review when it adds an integration with code", async () => {
      registered("demo", allGrants);
      state.archives.set("demo-int", { id: "demo-int", backend: { entry: "dist/index.js" } });
      const changes = (
        await previewExtensionInstall({
          manifest: manifest({ integrations: [integration] }),
          sourceTrust: "community",
        })
      ).changes;
      expect(changes).toMatchObject({
        addedIntegrations: ["demo-int"],
        addedCode: { backend: true, web: false },
        reviewRequired: true,
      });
    });

    it("needs a review when an integration that had no browser code gets some", async () => {
      registered("demo", allGrants);
      state.installed = manifest({ integrations: [integration] });
      state.installedIntegrations.set("demo-int", { id: "demo-int" });
      state.archives.set("demo-int", { id: "demo-int", frontend: { entry: "dist/web.js" } });
      const changes = (
        await previewExtensionInstall({
          manifest: manifest({ integrations: [integration] }),
          sourceTrust: "community",
        })
      ).changes;
      expect(changes).toMatchObject({
        addedIntegrations: [],
        addedCode: { backend: false, web: true },
        reviewRequired: true,
      });
      state.installedIntegrations.set("demo-int", {
        id: "demo-int",
        frontend: { entry: "dist/web.js" },
      });
      expect(
        (
          await previewExtensionInstall({
            manifest: manifest({ integrations: [integration] }),
            sourceTrust: "community",
          })
        ).changes?.reviewRequired,
      ).toBe(false);
    });

    it("refuses a change of inline publisher even within a shared directory", async () => {
      registered("demo", allGrants);
      state.claimRefusal = "Service id demo was installed from catalog a instead of catalog b";
      await expect(
        previewExtensionInstall({
          ...options(),
          catalogUrl: "https://example.test/team/releases/b.json",
          sourceUrl: "https://example.test/team/releases/b.json",
        }),
      ).resolves.toMatchObject({ problems: [state.claimRefusal], confirmation: null });
    });

    it("refuses a change of publisher when the source's trust changes", async () => {
      registered("demo", allGrants);
      state.claimRefusal = "Service id demo was installed from verified";
      await expect(previewExtensionInstall(options())).resolves.toMatchObject({
        problems: [state.claimRefusal],
        changes: { trustChange: null },
        confirmation: null,
      });
    });
  });

  describe("the confirmation", () => {
    it("covers the database roles, the source and the missing host directories", async () => {
      const preview = await previewExtensionInstall(options());
      expect(preview.databaseRoles).toEqual([
        {
          name: "demo_writer",
          serviceIds: ["demo"],
          createSchemas: ["demo"],
          searchPath: ["demo", "extensions"],
        },
      ]);
      expect(preview.missingHostPaths).toEqual([]);
      expect(preview.sourceUrl).toBeNull();
      const withSource = await previewExtensionInstall({
        ...options(),
        sourceUrl: "https://example.test/demo/extension.json",
      });
      expect(withSource.sourceUrl).toBe("https://example.test/demo/extension.json");
      expect(withSource.confirmation).not.toBe(preview.confirmation);
      const fromCatalog = await previewExtensionInstall({
        ...options(),
        sourceUrl: "https://example.test/demo/extension.json",
        catalogUrl: "https://example.test/catalog.json",
      });
      expect(fromCatalog.confirmation).not.toBe(withSource.confirmation);
      state.services.set(
        "demo",
        demoService({
          requests: {
            platformServices: ["postgis"],
            reachableByPlatform: true,
            database: {
              roles: [
                {
                  name: "demo_writer",
                  privileges: ["create-schema:demo", "create-schema:demo_two"],
                },
              ],
            },
          },
        }),
      );
      const moreSchemas = await previewExtensionInstall(options());
      expect(moreSchemas.databaseRoles[0]?.createSchemas).toEqual(["demo", "demo_two"]);
      expect(moreSchemas.confirmation).not.toBe(preview.confirmation);
    });

    it("names each missing host directory in its own field", async () => {
      state.missingHostPaths = ["/srv/b", "/srv/a"];
      const preview = await previewExtensionInstall(options());
      expect(preview.missingHostPaths).toEqual(["/srv/a", "/srv/b"]);
      expect(preview.confirmation).toBeNull();
    });

    it("does not depend on the collation of the runtime's locale", async () => {
      const first = (await previewExtensionInstall(options())).confirmation;
      const reversed = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
        this: string,
        other: string,
      ) {
        return this < other ? 1 : this > other ? -1 : 0;
      });
      try {
        expect((await previewExtensionInstall(options())).confirmation).toBe(first);
      } finally {
        reversed.mockRestore();
      }
    });
  });

  it("counts every grant and host port of a service the update adds", async () => {
    registered("demo", {
      approvedGrants: [
        "database-role:demo_writer",
        "platform-service:postgis",
        "reachable-by-platform",
      ],
    });
    state.services.set("demo-worker", {
      ...demoService({ requests: undefined, configSchema: undefined }),
      id: "demo-worker",
      container: {
        ...(demoService().container as object),
        gpu: { driver: "nvidia", count: 1, capabilities: ["gpu"] },
      },
      exposure: { hostPorts: [{ host: 8089, container: 8080 }] },
    });
    const update = manifest({
      services: [
        { repo: REPO, service: "demo" },
        { repo: REPO, service: "demo-worker" },
      ],
    });
    const changes = (await previewExtensionInstall({ manifest: update, sourceTrust: "community" }))
      .changes;
    expect(changes?.grants).toContainEqual({
      serviceId: "demo-worker",
      added: ["gpu"],
      removed: [],
    });
    expect(changes?.addedHostPorts).toEqual(["8089/tcp/127.0.0.1"]);
    expect(changes?.reviewRequired).toBe(true);
  });

  it("needs no review for an update that asks for nothing new", async () => {
    registered("demo", {
      approvedGrants: [
        "database-role:demo_writer",
        "platform-service:postgis",
        "reachable-by-platform",
      ],
    });
    expect((await previewExtensionInstall(options())).changes?.reviewRequired).toBe(false);
  });

  it("names a required setting an update adds that has no value yet", async () => {
    registered("demo", {
      approvedGrants: [
        "database-role:demo_writer",
        "platform-service:postgis",
        "reachable-by-platform",
      ],
    });
    state.storedKeys = [];
    expect((await previewExtensionInstall(options())).changes).toMatchObject({
      addedRequiredSettings: ["instanceId"],
      reviewRequired: true,
    });
  });

  it("asks again for a required value whose entry an update turns secret or plain", async () => {
    registered("demo", {
      approvedGrants: [
        "database-role:demo_writer",
        "platform-service:postgis",
        "reachable-by-platform",
      ],
    });
    // Stored sealed, while the entry being installed is plain.
    state.sealedKeys = ["instanceId"];
    const plain = await previewExtensionInstall(options());
    expect(plain.settings[0]?.hasValue).toBe(false);
    expect(plain.changes).toMatchObject({
      addedRequiredSettings: ["instanceId"],
      reviewRequired: true,
    });
    // Stored plain, while the entry being installed is secret.
    state.sealedKeys = [];
    const secret = await previewExtensionInstall({
      manifest: manifest({
        config: [
          {
            key: "instanceId",
            secret: true,
            targets: [{ component: "service:demo", key: "DEMO_INSTANCE_ID" }],
          },
        ],
      }),
      sourceTrust: "community",
    });
    expect(secret.changes?.addedRequiredSettings).toEqual(["instanceId"]);
  });

  it("warns when a requested platform service is not enabled", async () => {
    state.services.set(
      "demo",
      demoService({
        requests: { platformServices: ["overpass"] },
        configSchema: undefined,
      }),
    );
    const preview = await previewExtensionInstall({
      manifest: manifest({ config: [] }),
      sourceTrust: "community",
    });
    expect(preview.warningDetails).toContainEqual({
      code: "noOsmQueryEngine",
      params: { service: "demo" },
    });
    expect(preview.warnings).toContain(
      'Service "demo" requests OSM queries, but neither regol-server nor Overpass is enabled',
    );
    state.registered.push({
      enabled: true,
      isBuiltIn: true,
      manifest: { id: "regol-server", provides: ["osm-query"], container: { expose: [8080] } },
    });
    const withRegol = await previewExtensionInstall({
      manifest: manifest({ config: [] }),
      sourceTrust: "community",
    });
    expect(withRegol.warnings).toEqual([]);
  });

  it("lists every host path with the note that it must exist", async () => {
    state.services.set(
      "demo",
      demoService({
        requests: { hostPaths: [{ source: "/srv/demo", target: "/data", readOnly: true }] },
        configSchema: undefined,
      }),
    );
    const preview = await previewExtensionInstall({
      manifest: manifest({ config: [] }),
      sourceTrust: "community",
    });
    expect(preview.warnings).toContain(
      'Service "demo" mounts the host directory /srv/demo (read-only), which must exist on the host before the install',
    );
  });

  it("refuses an install that would pass the instance's limit of community services, naming it", async () => {
    for (let index = 0; index < 192; index++)
      state.registered.push({
        manifest: { ...demoService(), id: `other-${index}` },
        isBuiltIn: false,
        enabled: true,
        extension: { id: "other-ext", approvedGrants: [] },
      });
    const preview = await previewExtensionInstall(options());
    expect(preview.confirmation).toBeNull();
    expect(preview.problems).toContain(
      "This instance would hold 193 community services; at most 192 can be installed",
    );
  });

  it("refuses an install that would join more services to the extensions network than its subnet addresses", async () => {
    vi.stubEnv("OPENMAPX_EXTENSIONS_SUBNET", "10.231.0.0/28");
    try {
      const reachable = (index: number) => ({
        manifest: { ...demoService(), id: `other-${index}` },
        isBuiltIn: false,
        enabled: true,
        extension: { id: "other-ext", approvedGrants: ["reachable-by-platform"] },
      });
      // A /28 has 16 addresses: less network, broadcast, gateway, api and data-manager.
      for (let index = 0; index < 10; index++) state.registered.push(reachable(index));
      // One that does not join the network does not count.
      state.registered.push({
        ...reachable(99),
        extension: { id: "other-ext", approvedGrants: [] },
      });
      const fits = await previewExtensionInstall(options());
      expect(fits.problems.filter((problem) => problem.includes("extensions network"))).toEqual([]);
      state.registered.push(reachable(10));
      const preview = await previewExtensionInstall(options());
      expect(preview.confirmation).toBeNull();
      expect(preview.problems).toContain(
        "This instance would have 12 services that the platform reaches on the extensions network, but its subnet 10.231.0.0/28 (OPENMAPX_EXTENSIONS_SUBNET) has addresses for 11",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a volume name that belongs to another extension's service", async () => {
    state.registered.push({
      manifest: {
        ...demoService(),
        id: "demo-db",
        volumes: [{ name: "openmapx-demo-db-data", mountAt: "/data" }],
      },
      isBuiltIn: false,
      enabled: true,
      extension: { id: "other-ext", approvedGrants: [] },
    });
    // Uninstalled with its data kept: only its claim of the name is left.
    state.foreignServiceClaims = [{ name: "demo-cache", extensionId: "kept-ext" }];
    state.services.set(
      "demo",
      demoService({
        volumes: [
          { name: "openmapx-demo-db-data", mountAt: "/db" },
          { name: "openmapx-demo-cache-index", mountAt: "/cache" },
          { name: "openmapx-demo-own", mountAt: "/own" },
        ],
      }),
    );
    const preview = await previewExtensionInstall(options());
    expect(preview.confirmation).toBeNull();
    expect(preview.problems).toEqual(
      expect.arrayContaining([
        'Volume "openmapx-demo-db-data" of service "demo" is a volume of service "demo-db" of extension "other-ext"',
        'Volume "openmapx-demo-cache-index" of service "demo" is named like the volumes of service "demo-cache", which extension "kept-ext" claims',
      ]),
    );
    expect(preview.problems.filter((problem) => problem.includes("openmapx-demo-own"))).toEqual([]);
  });

  it("names the installed extensions that already provide a capability the services provide", async () => {
    state.services.set("demo", demoService({ provides: ["road-conditions-feed"] }));
    const alone = await previewExtensionInstall(options());
    expect(alone.providedCapabilities).toEqual([
      { capability: "road-conditions-feed", serviceIds: ["demo"], otherProviders: [] },
    ]);
    state.registered.push({
      manifest: { ...demoService(), id: "feed", provides: ["road-conditions-feed"] },
      isBuiltIn: false,
      enabled: true,
      extension: { id: "feed-ext", approvedGrants: ["reachable-by-platform"] },
    });
    const preview = await previewExtensionInstall(options());
    expect(preview.providedCapabilities).toEqual([
      {
        capability: "road-conditions-feed",
        serviceIds: ["demo"],
        otherProviders: [{ extensionId: "feed-ext", serviceId: "feed" }],
      },
    ]);
    expect(preview.warnings).toContain(
      'Service "demo" provides "road-conditions-feed", which extension "feed-ext" already provides with service "feed"; the platform reads one provider of a capability',
    );
    expect(preview.confirmation).not.toBe(alone.confirmation);
  });

  it("counts as other providers only the services the platform would read the capability from", async () => {
    state.services.set("demo", demoService({ provides: ["road-conditions-feed"] }));
    state.registered.push(
      {
        manifest: { ...demoService(), id: "stopped", provides: ["road-conditions-feed"] },
        isBuiltIn: false,
        enabled: false,
        extension: { id: "stopped-ext", approvedGrants: ["reachable-by-platform"] },
      },
      {
        manifest: { ...demoService(), id: "unreachable", provides: ["road-conditions-feed"] },
        isBuiltIn: false,
        enabled: true,
        extension: { id: "unreachable-ext", approvedGrants: [] },
      },
    );
    const preview = await previewExtensionInstall(options());
    expect(preview.providedCapabilities).toEqual([
      { capability: "road-conditions-feed", serviceIds: ["demo"], otherProviders: [] },
    ]);
    expect(preview.warnings.filter((warning) => warning.includes("already provides"))).toEqual([]);
  });

  it("reads a capability declared as an object entry, as the platform's endpoint selection does", async () => {
    state.services.set(
      "demo",
      demoService({
        provides: [{ capability: "road-conditions-feed", metadata: { region: "de" } }],
      }),
    );
    state.registered.push({
      manifest: {
        ...demoService(),
        id: "feed",
        provides: [{ capability: "road-conditions-feed" }],
      },
      isBuiltIn: false,
      enabled: true,
      extension: { id: "feed-ext", approvedGrants: ["reachable-by-platform"] },
    });
    const preview = await previewExtensionInstall(options());
    expect(preview.providedCapabilities).toEqual([
      {
        capability: "road-conditions-feed",
        serviceIds: ["demo"],
        otherProviders: [{ extensionId: "feed-ext", serviceId: "feed" }],
      },
    ]);
  });

  it("lists the problems instead of a confirmation when the install cannot work here", async () => {
    state.claimRefusal = 'Service id "demo" belongs to extension "other-ext"';
    state.missingHostPaths = ["/srv/missing"];
    state.services.set(
      "demo",
      demoService({
        configSchema: {
          properties: {
            DEMO_INSTANCE_ID: { type: "string" },
            DEMO_TOKEN: { type: "string" },
            ...Object.fromEntries(
              Array.from({ length: 520 }, (_, index) => [`FIELD_${index}`, { type: "string" }]),
            ),
          },
          required: ["DEMO_INSTANCE_ID", "DEMO_TOKEN"],
        },
      }),
    );
    const preview = await previewExtensionInstall(options());
    expect(preview.confirmation).toBeNull();
    expect(preview.problems).toEqual(
      expect.arrayContaining([
        'Service id "demo" belongs to extension "other-ext"',
        'Service "demo" requires "DEMO_TOKEN", which no config entry of the extension sets',
        expect.stringMatching(
          /^Service "demo" has 52\d configuration fields; a service may have at most 512$/,
        ),
        "Host path /srv/missing does not exist on the host; create it before installing",
      ]),
    );
  });

  it('lists settings with default "" as optional and does not require a review when an update adds them', async () => {
    state.services.set(
      "demo",
      demoService({
        configSchema: {
          properties: {
            DEMO_INSTANCE_ID: { type: "string" },
            CROWD_LICENSE: { type: "string", default: "" },
            CROWD_SOURCE_URI: { type: "string", default: "", pattern: "^https://" },
            INGEST_FEEDS: { type: "string", default: "" },
          },
          required: ["DEMO_INSTANCE_ID"],
        },
      }),
    );
    const withOptional = manifest({
      config: [
        { key: "instanceId", targets: [{ component: "service:demo", key: "DEMO_INSTANCE_ID" }] },
        {
          key: "crowdLicense",
          default: "",
          targets: [{ component: "service:demo", key: "CROWD_LICENSE" }],
        },
        {
          key: "crowdSourceUri",
          default: "",
          targets: [{ component: "service:demo", key: "CROWD_SOURCE_URI" }],
        },
        {
          key: "ingestFeeds",
          default: "",
          targets: [{ component: "service:demo", key: "INGEST_FEEDS" }],
        },
      ],
    });
    const first = await previewExtensionInstall({
      manifest: withOptional,
      sourceTrust: "community",
    });
    expect(first.problems).toEqual([]);
    expect(first.confirmation).toMatch(/^[a-f0-9]{64}$/);
    expect(
      first.settings.filter((entry) =>
        ["crowdLicense", "crowdSourceUri", "ingestFeeds"].includes(entry.key),
      ),
    ).toEqual([
      {
        key: "crowdLicense",
        secret: false,
        generated: false,
        required: false,
        hasValue: false,
        targets: [{ component: "service:demo", key: "CROWD_LICENSE" }],
      },
      {
        key: "crowdSourceUri",
        secret: false,
        generated: false,
        required: false,
        hasValue: false,
        targets: [{ component: "service:demo", key: "CROWD_SOURCE_URI" }],
      },
      {
        key: "ingestFeeds",
        secret: false,
        generated: false,
        required: false,
        hasValue: false,
        targets: [{ component: "service:demo", key: "INGEST_FEEDS" }],
      },
    ]);

    registered("demo", {
      approvedGrants: [
        "database-role:demo_writer",
        "platform-service:postgis",
        "reachable-by-platform",
      ],
    });
    const update = await previewExtensionInstall({
      manifest: withOptional,
      sourceTrust: "community",
    });
    expect(update.problems).toEqual([]);
    expect(update.changes?.addedRequiredSettings).toEqual([]);
    expect(update.changes?.reviewRequired).toBe(false);
  });
});
