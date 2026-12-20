import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { assert, describe, expect, it } from "vitest";
import {
  buildApiServiceEnv,
  DEFAULT_SELECTED_SERVICE_IDS,
  EXTENSION_PLATFORM_MEMBER_IDS,
  EXTENSION_REACHABLE_SERVICE_IDS,
  expandPresets,
  expandServiceSelection,
  type LoadedService,
  loadIntegrationSchemas,
  renderCompose,
  renderConfiguration,
  ServiceRegistry,
  validateServiceManifest,
} from "../services";
import { installedCompose } from "../services/__fixtures__/compose-path-host";

const repoRoot = join(__dirname, "..", "..", "..", "..");

describe("end-to-end: built-in manifests render to a valid compose", () => {
  async function renderApiEnvironment(infraDir: string) {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();
    const integrationSchemas = loadIntegrationSchemas(repoRoot);
    integrationSchemas.set("installed-example", {
      properties: { apiKey: { type: "string", "x-openmapx-secret": true } },
    });
    const { rendered } = renderConfiguration({
      infraDir,
      services: registry.list(),
      integrationSchemas,
      input: {
        domain: "example.com",
        selectedRoots: ["api", "data-manager"],
        serviceConfigs: [],
        serviceSecrets: [],
      },
    });
    const { services } = parseYaml(rendered.composeYaml) as {
      services: Record<string, { environment: Record<string, string>; env_file?: string[] }>;
    };
    const api = services.api;
    assert.isDefined(api);
    expect(api.env_file).toBeUndefined();
    expect(services["data-manager"]?.environment.OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation
      "${OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS:-}",
    );
    return api.environment;
  }

  it("only imports declared operator inputs and schema overrides into the API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openmapx-api-env-"));
    try {
      const environment = await renderApiEnvironment(dir);
      for (const name of [
        "ACME_EMAIL",
        "OPENMAPX_REGION",
        "OPENMAPX_HOST_DIR",
        "PUBLIC_BASE_URL",
        "OPENMAPX_FETCH_JSON_MAX_BYTES",
        "OPENMAPX_UPSTREAM_NAMESPACE",
        "DATA_MANAGER_PLAINTEXT_HOSTS",
        "MOTIS_DATA_DIR",
        "MOTIS_CAPABILITY_SNAPSHOT_PATH",
        "OPENMAPX_OVERPASS_TRANSIT_FALLBACK",
        "GITHUB_TOKEN",
        "PRIVACY_MONITOR_INTERVAL_MS",
        "PRIVACY_DEADLINE_REMINDER_INTERVAL_MS",
        "OPENMAPX_ALLOW_PRIVATE_FEED_HOSTS",
        "OPENMAPX_PLACE_ENRICH_CONCURRENCY",
        "OPENMAPX_DAWARICH_PRIVATE_HOSTS",
        "EXTENSION_REVOCATION_URL",
        "PHOTON_URL",
        "PELIAS_URL",
        "INTEGRATION_STREET_LEVEL_IMAGERY_PROVIDER",
        "INTEGRATION_GEOCODING_PROVIDER_ORDER",
        "INTEGRATION_PHOTOS_MAPILLARY_ACCESS_TOKEN",
        "INTEGRATION_INSTALLED_EXAMPLE_ENABLED",
        "INTEGRATION_INSTALLED_EXAMPLE_API_KEY",
        "SERVICE_VALHALLA_BUILD_ELEVATION",
      ])
        expect(environment[name], name).toBe(`\${${name}:-}`);
      const credentials = readFileSync(
        join(repoRoot, "infra/docker/.env.example"),
        "utf8",
      ).matchAll(/^#? *([A-Z][A-Z0-9_]*(?:PASSWORD|TOKEN|SECRET|KEY|AUTH))=/gm);
      const apiCredentials = new Set([
        "BETTER_AUTH_SECRET",
        "OSM_CLIENT_SECRET",
        "MAPILLARY_CLIENT_SECRET",
        "MAPTILER_API_KEY",
        "INTEGRATION_STREET_LEVEL_IMAGERY_MAPILLARY_ACCESS_TOKEN",
        "INTEGRATION_PHOTOS_MAPILLARY_ACCESS_TOKEN",
        "VALHALLA_API_KEY",
        "TOMTOM_TRAFFIC_KEY",
        "THUNDERFOREST_API_KEY",
        "EMAILLABS_APP_KEY",
        "EMAILLABS_SECRET_KEY",
        "LETTERMINT_API_TOKEN",
        "SMTP_PASSWORD",
        "GITHUB_TOKEN",
      ]);
      for (const [, name] of credentials) {
        assert.isDefined(name);
        if (!apiCredentials.has(name)) expect(JSON.stringify(environment)).not.toContain(name);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(installedCompose)(
    "resolves API overrides without importing unrelated or service credentials",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "openmapx-api-env-"));
      try {
        const environment = await renderApiEnvironment(dir);
        const file = join(dir, "compose.json");
        writeFileSync(
          file,
          JSON.stringify({ services: { api: { image: "fixture", environment } } }),
        );
        const envFile = join(dir, ".env");
        writeFileSync(
          envFile,
          [
            "UID=1000",
            "GID=1000",
            "SMTP_HOST=mail.example.com",
            "INTEGRATION_INSTALLED_EXAMPLE_API_KEY=integration-token",
            "INTEGRATION_INSTALLED_EXAMPLE_ENABLED=true",
            "SERVICE_VALHALLA_BUILD_ELEVATION=false",
            "SERVICE_OTHER_PUBLIC=private-marker",
            "INTEGRATION_INSTALLED_EXAMPLE_UNKNOWN=private-marker",
            "NEW_CREDENTIAL=private-marker",
            "NOMINATIM_THREADS=private-marker",
            "POSTGIS_MEMORY=private-marker",
            "NEXT_PUBLIC_MAP_STYLE_URL=private-marker",
            "POSTGRES_PASSWORD=private-marker",
            "MARTIN_DB_PASSWORD=private-marker",
            "NOMINATIM_DB_PASSWORD=private-marker",
            "TRANSITOUS_ALERT_GH_TOKEN=private-marker",
            "MOTIS_ELEVATORS_AUTH=private-marker",
            "SERVICE_DAWARICH_APP_DATABASE_PASSWORD=private-marker-db",
            "SERVICE_DAWARICH_SIDEKIQ_SECRET_KEY_BASE=private-marker-rails",
            "SERVICE_DAWARICH_APP_OIDC_CLIENT_SECRET=private-marker-client",
            "SERVICE_DAWARICH_POSTGIS_POSTGRES_PASSWORD=private-marker-postgis",
          ].join("\n"),
          { mode: 0o600 },
        );
        const resolved = execFileSync(
          installedCompose as string,
          ["--env-file", envFile, "-f", file, "config", "--format", "json"],
          { cwd: dir, env: { PATH: process.env.PATH }, encoding: "utf8" },
        );
        expect(resolved).not.toContain("private-marker");
        expect(JSON.parse(resolved).services.api.environment).toMatchObject({
          SMTP_HOST: "mail.example.com",
          INTEGRATION_INSTALLED_EXAMPLE_API_KEY: "integration-token",
          INTEGRATION_INSTALLED_EXAMPLE_ENABLED: "true",
          SERVICE_VALHALLA_BUILD_ELEVATION: "false",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("selects the Transitous runner with MOTIS and leaves it out of the default map", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();
    const defaults = expandServiceSelection(registry.list(), [...DEFAULT_SELECTED_SERVICE_IDS]);
    expect(defaults.enabledIds).toContain("data-manager");
    expect(defaults.enabledIds).not.toContain("transitous-runner");
    const transit = expandServiceSelection(registry.list(), ["motis"]);
    expect(transit.enabledIds).toContain("transitous-runner");
  });

  it("renders the full built-in set once every required producer exists", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const result = renderCompose(registry.enabled(), { domain: "example.com" });
    expect(result.hardlinkPlan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "data/pelias/placeholder",
          target: "data/pelias-placeholder/pelias-placeholder-data",
          consumerService: "pelias-placeholder",
          dataType: "pelias-placeholder-data",
        }),
        expect.objectContaining({
          source: "data/pelias/whosonfirst",
          target: "data/pelias-pip/pelias-whosonfirst-data",
          consumerService: "pelias-pip",
          dataType: "pelias-whosonfirst-data",
        }),
      ]),
    );
  });

  describe("extension networks", () => {
    function community(id: string): LoadedService {
      return {
        manifest: {
          id,
          name: id,
          version: "1.0.0",
          quality: "community",
          container: {
            image: `ghcr.io/openconditions/${id}`,
            tag: "latest",
            expose: [4100],
            memory: "256m",
          },
        },
        directory: `/community/${id}`,
        isBuiltIn: false,
        enabled: true,
        extension: { id: `${id}-ext`, approvedGrants: [] },
      };
    }

    function networksOf(composeYaml: string): Record<string, string[]> {
      const doc = parseYaml(composeYaml) as {
        services: Record<string, { networks?: Record<string, unknown> }>;
      };
      return Object.fromEntries(
        Object.entries(doc.services).map(([id, service]) => [
          id,
          Object.keys(service.networks ?? {}),
        ]),
      );
    }

    it("keeps transitous-runner off every extension network", async () => {
      const registry = new ServiceRegistry({ rootDir: repoRoot });
      await registry.load();
      expect(EXTENSION_PLATFORM_MEMBER_IDS).not.toContain("transitous-runner");
      expect(EXTENSION_REACHABLE_SERVICE_IDS).not.toContain("transitous-runner");
      const networks = networksOf(
        renderCompose(registry.enabled(), { domain: "example.com" }).composeYaml,
      );
      expect(networks["transitous-runner"]).toBeDefined();
      expect(
        networks["transitous-runner"]?.filter((name) => name.startsWith("openmapx-ext")),
      ).toEqual([]);
    });

    it("never joins a real built-in to a community service's own network", async () => {
      const registry = new ServiceRegistry({ rootDir: repoRoot });
      await registry.load();
      const all = [...registry.list(), community("openconditions-ingest")];
      const result = renderCompose(
        all.filter((s) => s.enabled),
        { domain: "example.com", allServices: all },
      );
      for (const [id, networks] of Object.entries(networksOf(result.composeYaml))) {
        if (id === "openconditions-ingest") continue;
        expect(
          networks.filter((name) => name.startsWith("openmapx-community-")),
          id,
        ).toEqual([]);
      }
      expect(JSON.stringify(result.warnings ?? [])).not.toContain("openconditions");
    });
  });

  it("publishes /api but denies the internal-only sub-prefix at the proxy", async () => {
    // These handlers are unauthenticated by design and are documented as
    // internal-only, so the bundled proxy must reject their public route.
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const result = renderCompose(registry.enabled(), { domain: "example.com" });
    const document = parseYaml(result.composeYaml) as {
      services: Record<string, { labels: Record<string, string> }>;
    };
    const labels = document.services.api?.labels;
    assert.isDefined(labels);
    expect(labels["traefik.http.routers.openmapx-api.rule"]).toContain("PathPrefix(`/api`)");
    const internal = Object.entries(labels).filter(
      ([key, value]) => key.endsWith(".rule") && value.includes("PathPrefix(`/api/internal`)"),
    );
    expect(internal).toHaveLength(1);
    const [internalRule] = internal;
    assert.isDefined(internalRule);
    expect(labels[internalRule[0].replace(/\.rule$/, ".middlewares")]?.split(",")).toContain(
      "internal-deny@file",
    );
  });

  it("keeps the regol input outside its private writable index directory", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();
    expect(expandPresets(["regol-server"])).toEqual(["regol-server"]);
    const result = renderCompose(
      registry
        .enabled()
        .filter((service) => ["data-manager", "regol-server"].includes(service.manifest.id)),
      { domain: "example.com", allServices: registry.list(), composeOutDir: "/repo/infra/docker" },
    );
    expect(result.writableBindDirs).toEqual(
      expect.arrayContaining([
        "/repo/infra/docker/data/regol-server",
        "/repo/infra/docker/data/.inputs/regol-server/osm-pbf",
      ]),
    );
    const { services } = parseYaml(result.composeYaml) as { services: Record<string, unknown> };
    expect(
      result.hardlinkPlan.find((entry) => entry.consumerService === "regol-server"),
    ).toMatchObject({
      source: "data/osm",
      target: "data/.inputs/regol-server/osm-pbf",
      targetFilename: "data.osm.pbf",
    });
    expect(services["regol-server"]).toMatchObject({
      image: expect.stringMatching(/^ghcr\.io\/openmapx\/regol-server:[^@]+@sha256:[a-f0-9]{64}$/),
      user: expect.stringMatching(/^\$\{UID:\?[^}]+\}:\$\{GID:\?[^}]+\}$/),
      ports: [`127.0.0.1:\${REGOL_SERVER_HOST_PORT:-8084}:8080`],
      volumes: expect.arrayContaining([
        "./data/.inputs/regol-server/osm-pbf:/osm:ro",
        "./data/regol-server:/var/lib/regol",
      ]),
      healthcheck: { test: ["CMD", "/regol-server", "healthcheck"], start_period: "6h" },
    });
    expect(buildApiServiceEnv(registry.enabled()).OPENMAPX_OSM_QUERY_ENGINES).toBe(
      "regol-server:8080,overpass:80",
    );
    expect(EXTENSION_REACHABLE_SERVICE_IDS).not.toContain("regol-server");
  });

  it("renders OSRM against a prepared osrm-graph product, not raw OSM PBFs", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const services = registry
      .list()
      .filter((service) => ["data-manager", "osrm"].includes(service.manifest.id));
    const result = renderCompose(services, {
      domain: "example.com",
      allServices: registry.list(),
      serviceConfigEnvKeys: new Map([["osrm", ["MMAP"]]]),
    });
    const osrmPlanEntry = result.hardlinkPlan.find((entry) => entry.consumerService === "osrm");

    expect(osrmPlanEntry).toEqual(
      expect.objectContaining({
        source: "data/osrm-graph",
        target: "data/osrm/osrm-graph",
        dataType: "osrm-graph",
      }),
    );
    const osrm = services.find((s) => s.manifest.id === "osrm");
    expect(osrm?.manifest.configSchema).toMatchObject({
      properties: { MMAP: { type: "boolean", default: true } },
    });
    // Compose must leave the variable for the container. A bare --mmap
    // would consume the graph path as its optional boolean argument.
    expect(parseYaml(result.composeYaml)).toMatchObject({
      services: {
        osrm: {
          environment: { MMAP: `\${SERVICE_OSRM_MMAP:-}` },
          command: [
            "sh",
            "-c",
            'exec osrm-routed --algorithm mld "--mmap=$${MMAP:-true}" /data/region.osrm',
          ],
        },
      },
    });
    expect(result.composeYaml).toContain("./data/osrm/osrm-graph:/data:ro");
    expect(result.composeYaml).not.toContain("./data/osrm/osm-pbf:/data");
  });

  it("renders TileServer with regional MBTiles, world PMTiles and local fonts", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const services = registry
      .list()
      .filter((service) => ["data-manager", "tileserver"].includes(service.manifest.id));
    const result = renderCompose(services, {
      domain: "example.com",
      allServices: registry.list(),
    });

    expect(result.hardlinkPlan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "data/tile-mbtiles",
          target: "data/tileserver/tile-mbtiles",
          consumerService: "tileserver",
          dataType: "tile-mbtiles",
        }),
        expect.objectContaining({
          source: "data/tile-fonts",
          target: "data/tileserver/tile-fonts",
          consumerService: "tileserver",
          dataType: "tile-fonts",
        }),
      ]),
    );
    expect(result.composeYaml).toContain("./data/tileserver/tile-mbtiles:/data/mbtiles:ro");
    expect(result.composeYaml).toContain("./data/tileserver/tile-fonts:/data/fonts:ro");
    expect(result.composeYaml).toContain("./data/openfreemap/live:/data/world:ro");
    expect(result.composeYaml).not.toContain("tile-styles");
    // Hosted-basemap builds have no tiles.mbtiles: TileServer serves whichever archive exists.
    expect(result.composeYaml).toContain("--ignore-missing-files");
    const config = JSON.parse(
      readFileSync(join(repoRoot, "services/tileserver/config/config.json"), "utf8"),
    ) as { data: Record<string, { mbtiles: string } | { pmtiles: string }> };
    expect(config.data).toEqual({
      openmapx: { mbtiles: "tiles.mbtiles" },
      street_detail: { mbtiles: "street_detail.mbtiles" },
      world: { pmtiles: "planet.pmtiles" },
    });
  });

  it("renders OTP against a prepared otp-graph product, not raw OSM or GTFS inputs", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const services = registry
      .list()
      .filter((service) => ["data-manager", "otp"].includes(service.manifest.id));
    const result = renderCompose(services, {
      domain: "example.com",
      allServices: registry.list(),
    });
    const otpPlanEntry = result.hardlinkPlan.find((entry) => entry.consumerService === "otp");

    expect(otpPlanEntry).toEqual(
      expect.objectContaining({
        source: "data/otp-graph",
        target: "data/otp/otp-graph",
        dataType: "otp-graph",
      }),
    );
    expect(result.composeYaml).toContain("./data/otp/otp-graph:/var/opentripplanner");
    expect(result.composeYaml).not.toContain("./data/otp/otp-graph:/var/opentripplanner:ro");
    expect(result.composeYaml).not.toContain("./data/otp/osm-pbf");
    expect(result.composeYaml).not.toContain("./data/otp/gtfs");
  });

  it("renders MOTIS as a pipeline-owned writable bind-mount, not a hardlinked product", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const services = registry
      .list()
      .filter((service) => ["data-manager", "motis"].includes(service.manifest.id));
    const result = renderCompose(services, {
      domain: "example.com",
      allServices: registry.list(),
      composeOutDir: "/repo/infra/docker",
    });

    // The MOTIS dataset is owned + atomically swapped by the data-manager
    // pipeline, so it's a plain writable bind-mount with NO producer/hardlink
    // indirection (the hardlink sentinel/prune model can't carry the
    // container-built import output the swap depends on).
    const motisPlanEntry = result.hardlinkPlan.find((entry) => entry.consumerService === "motis");
    expect(motisPlanEntry).toBeUndefined();

    // Writable (no `:ro`) — MOTIS imports in place + writes its compiled
    // timetable into the dataset its alias names. It mounts the directory
    // that holds the aliases, so it sees an alias change without being
    // recreated.
    expect(result.composeYaml).toContain("./data/motis:/motis-data");
    expect(result.composeYaml).not.toContain("./data/motis:/motis-data:ro");
    expect(result.composeYaml).not.toContain("./data/motis/live:");
    // The deploy step pre-creates this writable data dir as the data-owning user.
    expect(result.writableBindDirs?.some((d) => d.endsWith("/data/motis"))).toBe(true);
    expect(result.composeYaml).not.toContain("./data/motis/osm-pbf");
    expect(result.composeYaml).not.toContain("./data/motis/gtfs");
  });

  it("pre-creates the data directories a service mounts read-only", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const services = registry
      .list()
      .filter((service) =>
        ["data-manager", "api", "transitous-runner"].includes(service.manifest.id),
      );
    const result = renderCompose(services, {
      domain: "example.com",
      allServices: registry.list(),
      composeOutDir: "/repo/infra/docker",
    });

    // The data-manager writes these directories, so Docker must not create
    // them as root when the stack first starts.
    expect(result.composeYaml).toContain("./data/motis:/var/lib/openmapx/motis:ro");
    expect(result.composeYaml).toContain("./data/.transitous-catalog:/data/.transitous-catalog:ro");
    expect(result.writableBindDirs).toEqual(
      expect.arrayContaining([
        "/repo/infra/docker/data/motis",
        "/repo/infra/docker/data/.transitous-catalog",
      ]),
    );
  });

  it("renders Pelias with produced placeholder and PIP data plus explicit runtime dependencies", async () => {
    const registry = new ServiceRegistry({ rootDir: repoRoot });
    await registry.load();

    const services = registry
      .list()
      .filter((service) =>
        ["data-manager", "elasticsearch", "pelias", "pelias-placeholder", "pelias-pip"].includes(
          service.manifest.id,
        ),
      );
    const result = renderCompose(services, {
      domain: "example.com",
      allServices: registry.list(),
      composeOutDir: "/repo/infra/docker",
    });

    expect(result.hardlinkPlan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "data/pelias/placeholder",
          target: "data/pelias-placeholder/pelias-placeholder-data",
          consumerService: "pelias-placeholder",
          dataType: "pelias-placeholder-data",
        }),
        expect.objectContaining({
          source: "data/pelias/whosonfirst",
          target: "data/pelias-pip/pelias-whosonfirst-data",
          consumerService: "pelias-pip",
          dataType: "pelias-whosonfirst-data",
        }),
      ]),
    );
    expect(result.composeYaml).toContain(
      "./data/pelias-placeholder/pelias-placeholder-data:/data/placeholder:ro",
    );
    expect(result.composeYaml).toContain(
      "./data/pelias-pip/pelias-whosonfirst-data:/data/whosonfirst:ro",
    );
    // The index lives in the data tree (not a named volume) so a Pelias
    // build can be exported and served elsewhere.
    expect(result.composeYaml).toContain(
      "./data/pelias/elasticsearch:/usr/share/elasticsearch/data",
    );
    expect(result.composeYaml).not.toContain("openmapx-esdata");
    expect(result.writableBindDirs?.some((dir) => dir.endsWith("/data/pelias/elasticsearch"))).toBe(
      true,
    );
    expect(result.composeYaml).toContain("pelias-placeholder:");
    expect(result.composeYaml).toContain("pelias-pip:");
    expect(result.composeYaml).toContain("pelias-placeholder:\n        condition: service_started");
    expect(result.composeYaml).toContain("pelias-pip:\n        condition: service_started");
  });

  describe("managed Dawarich bundle", () => {
    it("selects the complete isolated topology without an app-to-worker runtime edge", async () => {
      const registry = new ServiceRegistry({ rootDir: repoRoot });
      await registry.load();

      const selection = expandServiceSelection(registry.list(), ["dawarich-app"]);
      expect(selection.missingIds).toEqual([]);
      expect(selection.warnings).toEqual([]);
      expect(selection.enabledIds).toEqual(
        new Set([
          "traefik",
          "dawarich-app",
          "dawarich-sidekiq",
          "dawarich-postgis",
          "dawarich-redis",
        ]),
      );

      const app = registry.get("dawarich-app")?.manifest;
      const worker = registry.get("dawarich-sidekiq")?.manifest;
      expect(registry.get("dawarich-redis")?.manifest.license).toBe(
        "RSALv2 OR SSPL-1.0 OR AGPL-3.0",
      );
      expect(app?.container).toMatchObject({
        image: "freikin/dawarich",
        expose: [3000],
        entrypoint: ["/usr/local/bin/openmapx-entrypoint.sh"],
        command: ["bin/rails", "server", "-p", "3000", "-b", "::"],
        healthcheck: {
          type: "http",
          path: "/api/v1/health",
          port: 3000,
        },
      });
      expect(app?.container.dependsOn).toEqual([
        { service: "dawarich-postgis", condition: "service_healthy" },
        { service: "dawarich-redis", condition: "service_healthy" },
      ]);
      expect(app?.selectionDependencies).toEqual(["dawarich-sidekiq"]);
      expect(app?.container.dependsOn?.map((dependency) => dependency.service)).not.toContain(
        "dawarich-sidekiq",
      );
      expect(worker?.container.dependsOn).toEqual([
        { service: "dawarich-postgis", condition: "service_healthy" },
        { service: "dawarich-redis", condition: "service_healthy" },
        { service: "dawarich-app", condition: "service_healthy" },
      ]);

      const appEnvironment = app?.container.environment;
      // biome-ignore-start lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation syntax
      expect(appEnvironment).toMatchObject({
        RAILS_ENV: "production",
        REDIS_URL: "redis://openmapx-dawarich-redis:6379",
        DATABASE_HOST: "openmapx-dawarich-postgis",
        DATABASE_PORT: "5432",
        DATABASE_USERNAME: "postgres",
        DATABASE_NAME: "dawarich_production",
        APPLICATION_HOSTS: "timeline.${DOMAIN:-localhost}",
        APPLICATION_PROTOCOL: "https",
        RAILS_LOG_TO_STDOUT: "true",
        SELF_HOSTED: "true",
        STORE_GEODATA: "true",
        OIDC_AUTO_REGISTER: "true",
        OIDC_PROVIDER_NAME: "OpenMapX",
        OIDC_PKCE_ENABLED: "true",
        OIDC_ISSUER: "https://${DOMAIN:-localhost}/api/auth",
        OIDC_REDIRECT_URI:
          "https://timeline.${DOMAIN:-localhost}/users/auth/openid_connect/callback",
        ALLOW_EMAIL_PASSWORD_REGISTRATION: "false",
      });
      // biome-ignore-end lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation syntax
      for (const key of ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"]) {
        expect(appEnvironment).not.toHaveProperty(key);
      }
      const appConfig = (app?.configSchema?.properties ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      for (const key of [
        "APPLICATION_HOSTS",
        "APPLICATION_URL",
        "DOMAIN",
        "APPLICATION_PROTOCOL",
        "TIME_ZONE",
        "REDIS_URL",
        "DATABASE_HOST",
        "DATABASE_PORT",
        "DATABASE_USERNAME",
        "DATABASE_NAME",
        "OIDC_CLIENT_ID",
        "OIDC_ISSUER",
        "OIDC_REDIRECT_URI",
        "OIDC_PROVIDER_NAME",
        "OIDC_AUTO_REGISTER",
        "OIDC_PKCE_ENABLED",
        "WEB_CONCURRENCY",
        "RAILS_MAX_THREADS",
        "LOG_MAX_SIZE",
        "LOG_MAX_FILE",
      ]) {
        expect(appConfig[key]?.type, key).toBe("string");
        expect(appConfig[key]?.["x-openmapx-secret"], key).not.toBe(true);
      }
      for (const key of ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"]) {
        expect(appConfig[key]?.["x-openmapx-secret"], key).toBe(true);
      }
      const workerConfig = (worker?.configSchema?.properties ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      for (const key of ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"]) {
        expect(workerConfig[key]?.["x-openmapx-secret"], key).toBe(true);
      }
      const postgisConfig = (registry.get("dawarich-postgis")?.manifest.configSchema?.properties ??
        {}) as Record<string, Record<string, unknown>>;
      expect(postgisConfig.POSTGRES_USER?.type).toBe("string");
      expect(postgisConfig.POSTGRES_DB?.type).toBe("string");
      expect(app?.bindMounts).toEqual([
        {
          source: "scripts/openmapx-entrypoint.sh",
          target: "/usr/local/bin/openmapx-entrypoint.sh",
          readOnly: true,
        },
      ]);
      expect(app?.volumes).toEqual([
        {
          name: "openmapx-dawarich-public",
          mountAt: "/var/app/public",
          backup: true,
          backupMode: "tar",
        },
        {
          name: "openmapx-dawarich-watched",
          mountAt: "/var/app/tmp/imports/watched",
          backup: true,
          backupMode: "tar",
        },
        {
          name: "openmapx-dawarich-storage",
          mountAt: "/var/app/storage",
          backup: true,
          backupMode: "tar",
        },
      ]);

      expect(worker?.container).toMatchObject({
        image: "freikin/dawarich",
        entrypoint: ["/usr/local/bin/openmapx-entrypoint.sh"],
        command: ["sidekiq"],
        healthcheck: {
          type: "exec",
          command: ["pgrep", "-f", "sidekiq"],
        },
      });
      expect(worker?.container.environment).toMatchObject(appEnvironment ?? {});
      expect(worker?.bindMounts).toEqual([
        {
          source: "scripts/openmapx-entrypoint.sh",
          target: "/usr/local/bin/openmapx-entrypoint.sh",
          readOnly: true,
        },
      ]);
      expect(worker?.volumes).toEqual(
        app?.volumes?.map((volume) => ({ ...volume, backup: false, backupMode: undefined })),
      );
    });

    it("keeps every Dawarich container off openmapx and lets only Traefik and the API reach the app", async () => {
      const registry = new ServiceRegistry({ rootDir: repoRoot });
      await registry.load();
      const render = (dawarich: boolean) => {
        const services = registry.list().map((service) => ({
          ...service,
          enabled: service.manifest.id.startsWith("dawarich-")
            ? dawarich
            : ["traefik", "api", "postgis", "redis"].includes(service.manifest.id),
        }));
        return parseYaml(renderCompose(services, { domain: "example.com" }).composeYaml) as {
          services: Record<string, { networks: string[] | Record<string, unknown> }>;
          networks: Record<string, unknown>;
        };
      };
      // Each service answers to its project-unique name on every network it joins.
      const on = (id: string, networks: string[]) =>
        Object.fromEntries(networks.map((network) => [network, { aliases: [`openmapx-${id}`] }]));

      const doc = render(true);
      expect(doc.services["dawarich-app"]?.networks).toEqual(
        on("dawarich-app", ["openmapx-private-dawarich", "openmapx-private-dawarich-ingress"]),
      );
      for (const id of ["dawarich-sidekiq", "dawarich-postgis", "dawarich-redis"]) {
        expect(doc.services[id]?.networks).toEqual(on(id, ["openmapx-private-dawarich"]));
      }
      expect(doc.services.traefik?.networks).toEqual(
        on("traefik", ["openmapx", "openmapx-private-dawarich-ingress"]),
      );
      expect(doc.services.api?.networks).toEqual(
        on("api", ["openmapx", "openmapx-private-dawarich-ingress", "openmapx-extensions"]),
      );
      expect(doc.services.postgis?.networks).toEqual(
        on("postgis", ["openmapx", "openmapx-ext-postgis"]),
      );
      expect(doc.services.redis?.networks).toEqual(on("redis", ["openmapx"]));

      const withoutDawarich = render(false);
      expect(withoutDawarich.services.traefik?.networks).toEqual(on("traefik", ["openmapx"]));
      expect(withoutDawarich.services.api?.networks).toEqual(
        on("api", ["openmapx", "openmapx-extensions"]),
      );
      expect(Object.keys(withoutDawarich.networks)).toEqual([
        "openmapx",
        "openmapx-extensions",
        "openmapx-ext-postgis",
      ]);
    });

    it("renders the pinned private data services, shared app data, file-only secrets and host-only TLS route", async () => {
      const registry = new ServiceRegistry({ rootDir: repoRoot });
      await registry.load();
      const selection = expandServiceSelection(registry.list(), ["dawarich-app"]);
      registry.applyEnabledIds(selection.enabledIds);

      const secretKeys = ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"];
      const { composeYaml } = renderCompose(registry.enabled(), {
        domain: "example.test",
        allServices: registry.list(),
        serviceConfigEnvKeys: new Map([
          ["dawarich-app", ["OIDC_CLIENT_ID"]],
          ["dawarich-sidekiq", ["OIDC_CLIENT_ID"]],
        ]),
        serviceSecretKeys: new Map([
          ["dawarich-postgis", ["POSTGRES_PASSWORD"]],
          ["dawarich-app", secretKeys],
          ["dawarich-sidekiq", secretKeys],
        ]),
      });
      const compose = parseYaml(composeYaml) as {
        services: Record<
          string,
          {
            image: string;
            ports?: string[];
            volumes?: string[];
            environment?: Record<string, string>;
            secrets?: Array<{ source: string; target: string }>;
            labels?: Record<string, string>;
            depends_on?: Record<string, { condition: string }>;
          }
        >;
        volumes: Record<string, null>;
      };

      expect(Object.keys(compose.services).sort()).toEqual([
        "dawarich-app",
        "dawarich-postgis",
        "dawarich-redis",
        "dawarich-sidekiq",
        "traefik",
      ]);
      for (const id of ["dawarich-postgis", "dawarich-redis", "dawarich-app", "dawarich-sidekiq"]) {
        const service = registry.get(id);
        assert.isDefined(service, id);
        const container = service.manifest.container;
        expect(container.digest, id).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(compose.services[id]?.image).toBe(
          `${container.image}:${container.tag}@${container.digest}`,
        );
      }
      const appImage = compose.services["dawarich-app"]?.image;
      assert.isDefined(appImage);
      expect(appImage).toBe(compose.services["dawarich-sidekiq"]?.image);
      expect(compose.services["dawarich-postgis"]?.ports).toBeUndefined();
      expect(compose.services["dawarich-redis"]?.ports).toBeUndefined();
      expect(compose.services["dawarich-app"]?.depends_on).not.toHaveProperty("dawarich-sidekiq");

      const appVolumes = compose.services["dawarich-app"]?.volumes ?? [];
      const workerVolumes = compose.services["dawarich-sidekiq"]?.volumes ?? [];
      expect(appVolumes).toEqual(
        expect.arrayContaining([
          "openmapx-dawarich-public:/var/app/public",
          "openmapx-dawarich-watched:/var/app/tmp/imports/watched",
          "openmapx-dawarich-storage:/var/app/storage",
        ]),
      );
      expect(workerVolumes).toEqual(
        expect.arrayContaining([
          "openmapx-dawarich-public:/var/app/public",
          "openmapx-dawarich-watched:/var/app/tmp/imports/watched",
          "openmapx-dawarich-storage:/var/app/storage",
        ]),
      );
      expect(appVolumes.join("\n")).not.toContain("openmapx-dawarich-db-data");
      expect(Object.keys(compose.volumes).sort()).toEqual([
        "openmapx-dawarich-db-data",
        "openmapx-dawarich-public",
        "openmapx-dawarich-redis-data",
        "openmapx-dawarich-storage",
        "openmapx-dawarich-watched",
        "openmapx-traefik-acme",
      ]);
      expect(Object.keys(compose.volumes)).not.toContain("openmapx-pgdata");
      expect(Object.keys(compose.volumes)).not.toContain("openmapx-redisdata");

      for (const serviceId of ["dawarich-app", "dawarich-sidekiq"]) {
        const service = compose.services[serviceId];
        expect(service?.environment?.DATABASE_HOST).toBe("openmapx-dawarich-postgis");
        expect(service?.environment?.DATABASE_NAME).toBe("dawarich_production");
        const prefix = serviceId.replaceAll("-", "_").toUpperCase();
        expect(service?.environment?.OIDC_CLIENT_ID).toBe(`\${SERVICE_${prefix}_OIDC_CLIENT_ID:-}`);
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation syntax
        expect(service?.environment?.OIDC_ISSUER).toBe("https://${DOMAIN:-localhost}/api/auth");
        expect(service?.environment?.DATABASE_PASSWORD).toBeUndefined();
        expect(service?.environment?.SECRET_KEY_BASE).toBeUndefined();
        expect(service?.environment?.OIDC_CLIENT_SECRET).toBeUndefined();
        expect(service?.secrets).toEqual(
          secretKeys.map((target) => ({ source: `${serviceId}__${target}`, target })),
        );
      }
      expect(compose.services["dawarich-postgis"]?.environment?.POSTGRES_PASSWORD).toBeUndefined();
      expect(compose.services["dawarich-postgis"]?.secrets).toEqual([
        { source: "dawarich-postgis__POSTGRES_PASSWORD", target: "POSTGRES_PASSWORD" },
      ]);
      expect(composeYaml).not.toContain("password:-");
      expect(composeYaml).not.toContain("CHANGE_ME");

      const labels = compose.services["dawarich-app"]?.labels;
      expect(labels?.["traefik.http.routers.openmapx-dawarich-app.rule"]).toBe(
        "Host(`timeline.example.test`)",
      );
      expect(labels?.["traefik.http.routers.openmapx-dawarich-app.entrypoints"]).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation
        "${OPENMAPX_PROXY_ENTRYPOINT:-websecure}",
      );
      expect(labels?.["traefik.http.routers.openmapx-dawarich-app.tls.certresolver"]).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Docker Compose interpolation
        "${OPENMAPX_PROXY_CERT_RESOLVER:-letsencrypt}",
      );
      expect(labels?.["traefik.http.services.openmapx-dawarich-app.loadbalancer.server.port"]).toBe(
        "3000",
      );
      expect(composeYaml).not.toContain("PathPrefix(`/dawarich-app`)");
    });
  });

  describe("first-party manifest provenance", () => {
    const builtInManifestPaths = readdirSync(join(repoRoot, "services"), {
      withFileTypes: true,
    })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"))
      .map((e) => join(repoRoot, "services", e.name, "service.json"))
      .filter((p) => existsSync(p));

    it("loads and validates every shipped manifest under first-party provenance without warnings", async () => {
      expect(builtInManifestPaths.length).toBeGreaterThan(0);
      const warnings: string[] = [];
      const registry = new ServiceRegistry({ rootDir: repoRoot, warnings });
      await registry.load();
      expect(warnings).toEqual([]);
      const discoveredIds = builtInManifestPaths
        .map((path) => JSON.parse(readFileSync(path, "utf8")).id)
        .sort();
      expect(
        registry
          .list()
          .filter((service) => service.isBuiltIn)
          .map((service) => service.manifest.id)
          .sort(),
      ).toEqual(discoveredIds);
      for (const path of builtInManifestPaths) {
        const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
        const result = validateServiceManifest(raw, { firstParty: true });
        expect(result.valid, `${path}: ${result.errors.join("; ")}`).toBe(true);
      }
    });

    it("declares an explicit mode for every first-party backup volume", () => {
      for (const path of builtInManifestPaths) {
        const raw = JSON.parse(readFileSync(path, "utf-8")) as {
          volumes?: Array<{ name: string; backup?: boolean; backupMode?: unknown }>;
        };
        for (const volume of raw.volumes ?? []) {
          if (volume.backup === true) {
            expect(volume.backupMode, `${path}: ${volume.name}`).toMatch(/^(tar|pg_dump)$/);
          }
        }
      }
    });

    it("rejects every shipped manifest when it arrives without first-party provenance", () => {
      for (const path of builtInManifestPaths) {
        const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
        const result = validateServiceManifest(raw, { firstParty: false });
        expect(result.valid, `${path} was accepted as a community manifest`).toBe(false);
      }
    });
  });
});
