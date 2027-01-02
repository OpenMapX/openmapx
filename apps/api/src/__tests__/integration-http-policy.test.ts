import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setNominatimServices, setPhotonServices } from "@openmapx/integration-framework";
import { describe, expect, it, vi } from "vitest";
import {
  endpointSources,
  engineConfigurationError,
  requiredCredentials,
} from "../utils/engine-endpoints";
import { integrationHttpPolicy, isBackupDestination } from "../utils/integration-http-policy";

function manifest(id: string) {
  return JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../../../integrations/${id}/manifest.json`, import.meta.url)),
      "utf8",
    ),
  );
}
const integration = { id: "community-weather", isBuiltIn: false, manifest: {}, config: {} };

describe("integration HTTP private-host policy", () => {
  it("allows only the integration's own enabled resolved requirements", () => {
    expect(
      integrationHttpPolicy(
        integration,
        new Map([
          ["engine", { serviceId: "engine", enabled: true, url: "http://own-engine:8000" }],
          ["disabled", { serviceId: "disabled", enabled: false, url: "http://disabled-engine" }],
        ]),
        {},
        { extensionId: "weather-package", serviceExtensionId: () => "weather-package" },
      ).allowPrivateHosts,
    ).toEqual(["own-engine"]);
  });

  it.each(["traefik", "data-manager", "api", "redis", "postgis", "other-engine"])(
    "refuses a community requirement on %s even when its owner lookup claims the same package",
    (serviceId) => {
      expect(
        integrationHttpPolicy(
          integration,
          new Map([[serviceId, { serviceId, enabled: true, url: `http://openmapx-${serviceId}` }]]),
          {},
          {
            extensionId: "weather-package",
            serviceExtensionId: (id) =>
              id === "other-engine" ? "another-package" : "weather-package",
          },
        ).allowPrivateHosts,
      ).toEqual([]);
    },
  );

  it("lets an extension ask the data engines it requires, such as the platform's MOTIS", () => {
    expect(
      integrationHttpPolicy(
        integration,
        new Map([["motis", { serviceId: "motis", enabled: true, url: "http://openmapx-motis" }]]),
        {},
        { extensionId: "weather-package", serviceExtensionId: () => undefined },
      ).allowPrivateHosts,
    ).toEqual(["openmapx-motis"]);
  });

  it("trusts the addresses an administrator entered, and no default the manifest brings", () => {
    const properties = {
      server: { type: "string", format: "url", default: "http://10.0.0.1" },
      tiles: { type: "string", "x-openmapx-private-endpoint": true },
      note: { type: "string" },
      apiKey: { type: "string", format: "url", "x-openmapx-secret": true },
    };
    const policy = (config: Record<string, string>) =>
      integrationHttpPolicy(
        { ...integration, manifest: { configSchema: { properties } }, config },
        new Map(),
        {},
      );
    expect(
      policy({
        server: "http://192.168.1.20:8080/v1",
        tiles: "https://tiles.internal",
        note: "http://10.0.0.2",
        apiKey: "http://10.0.0.3",
      }),
    ).toMatchObject({
      allowPrivateHosts: [],
      engineOrigins: ["http://192.168.1.20:8080", "https://tiles.internal"],
      // Only a literal local address is known to belong to this instance.
      managedOrigins: ["http://192.168.1.20:8080"],
    });
    expect(
      policy({ server: "http://10.0.0.1", tiles: "http://user:secret@10.0.0.4" }),
    ).toMatchObject({ engineOrigins: [], managedOrigins: [] });
  });

  it("sends a token to the one address entered, and to none when there are two", () => {
    const field = { type: "string", format: "url" };
    const authorization = (config: Record<string, string>) =>
      integrationHttpPolicy(
        {
          ...integration,
          manifest: { configSchema: { properties: { a: field, b: field } } },
          config: { endpointAuthorization: "Bearer token", ...config },
        },
        new Map(),
        {},
      ).authorization;
    expect(authorization({ a: "https://one.example/v1" })).toEqual({
      origin: "https://one.example",
      value: "Bearer token",
    });
    expect(authorization({ a: "https://one.example", b: "https://two.example" })).toBeUndefined();
    // Never in clear text across the internet.
    expect(authorization({ a: "http://one.example" })).toBeUndefined();
  });

  it("sends a token to the extension's own default address, which stays public", () => {
    const server = { type: "string", format: "url", default: "https://api.example/v1" };
    expect(
      integrationHttpPolicy(
        {
          ...integration,
          manifest: { configSchema: { properties: { server } } },
          config: { server: server.default, endpointAuthorization: "Bearer token" },
        },
        new Map(),
        {},
      ),
    ).toMatchObject({
      engineOrigins: [],
      authorization: { origin: "https://api.example", value: "Bearer token" },
    });
  });

  it("fails closed when the integration or service has no recorded owner", () => {
    const services = new Map([
      ["engine", { serviceId: "engine", enabled: true, url: "http://engine" }],
    ]);
    expect(integrationHttpPolicy(integration, services, {}).allowPrivateHosts).toEqual([]);
    expect(
      integrationHttpPolicy(
        integration,
        services,
        {},
        {
          extensionId: "weather-package",
          serviceExtensionId: () => undefined,
        },
      ).allowPrivateHosts,
    ).toEqual([]);
  });

  it("retains built-in requirements on core and other packages' services", () => {
    expect(
      integrationHttpPolicy(
        { ...integration, isBuiltIn: true },
        new Map(
          ["data-manager", "other-engine"].map((serviceId) => [
            serviceId,
            {
              serviceId,
              enabled: true,
              url: `http://openmapx-${serviceId}`,
            },
          ]),
        ),
        {},
      ).allowPrivateHosts,
    ).toEqual(["openmapx-data-manager", "openmapx-other-engine"]);
  });

  it("does not grant community configuration or a forged built-in id an exception", () => {
    expect(
      integrationHttpPolicy(
        { ...integration, id: "routing-valhalla", config: { endpoint: "http://private-host" } },
        new Map(),
        { VALHALLA_URL: "http://operator-host" },
      ).allowPrivateHosts,
    ).toEqual([]);
  });

  it.each([
    ["geocoding", "nominatimUrl"],
    ...[
      "routing-osrm",
      "geocoding-nominatim",
      "geocoding-pelias",
      "geocoding-photon",
      "geocoding-motis",
      "live-transit-motis",
    ].map((id) => [id, "endpoint"]),
    ["routing-valhalla", "endpoint"],
    ["routing-brouter", "endpoint"],
    ["transit-otp", "endpoint"],
    ["transit-motis", "endpoint"],
    ["transit-motis", "transitousUrl"],
    ["geocoding-entur", "endpoint"],
    ["transit-entur", "journeyPlannerEndpoint"],
    ["transit-entur", "vehiclesEndpoint"],
    ["transit-entur", "geocoderEndpoint"],
    ["transit-entur", "nsrEndpoint"],
    ["live-transit-entur", "journeyPlannerEndpoint"],
    ["live-transit-entur", "vehiclesEndpoint"],
    ...[
      "ojpEndpoint",
      "ojpFareEndpoint",
      "fallbackEndpoint",
      "gtfsSaEndpoint",
      "gtfsRtEndpoint",
      "siriSxEndpoint",
      "siriSxUnplannedEndpoint",
      "formationEndpoint",
    ].map((key) => ["transit-opentransportdata-ch", key]),
    ...["seamarkTileBase", "depthWmsUrl", "gebcoWmsUrl", "noaaWmsUrl", "kartverketWmsUrl"].map(
      (key) => ["overlay-nautical", key],
    ),
  ])("retains the configured private endpoint for %s / %s", (id, key) => {
    const policy = integrationHttpPolicy(
      {
        ...integration,
        id,
        manifest: manifest(id),
        isBuiltIn: true,
        config: {
          [key]: "https://configured-private:8443/path",
        },
      },
      new Map(),
      {},
    );
    expect(policy.engineOrigins).toEqual(["https://configured-private:8443"]);
    expect(policy.allowPrivateHosts).toEqual([]);
  });

  it.each([
    ["routing-osrm", "OSRM_URL"],
    ["geocoding-photon", "PHOTON_URL"],
    ["geocoding-pelias", "PELIAS_URL"],
    ["geocoding-nominatim", "NOMINATIM_URL"],
    ["routing-valhalla", "VALHALLA_URL"],
    ["transit-motis", "MOTIS_URL"],
    ["transit-motis", "TRANSITOUS_URL"],
    ["bike-sharing", "MOTIS_URL"],
    ["bike-sharing", "TRANSITOUS_URL"],
    ["car-sharing", "MOTIS_URL"],
    ["car-sharing", "TRANSITOUS_URL"],
    ["scooter-sharing", "MOTIS_URL"],
    ["scooter-sharing", "TRANSITOUS_URL"],
    ["routing", "DATA_MANAGER_URL"],
  ])("retains the operator endpoint for %s / %s", (id, key) => {
    const policy = integrationHttpPolicy(
      {
        ...integration,
        id,
        manifest: manifest(id),
        isBuiltIn: true,
        config: {},
      },
      new Map(),
      { [key]: "https://configured-private:4000" },
    );
    if (id === "routing") expect(policy.allowPrivateHosts).toEqual(["configured-private"]);
    else expect(policy.engineOrigins).toEqual(["https://configured-private:4000"]);
  });

  it.each([
    ["example-provider", "example-ingest", "EXAMPLE_PROVIDER_URL"],
    ["example-reports", "example-reports-api", "EXAMPLE_REPORTS_URL"],
  ])(
    "allows %s only the %s service the registry resolved, not an environment endpoint",
    (id, serviceId, key) => {
      const env = { [key]: "http://configured-private:4000" };
      expect(
        integrationHttpPolicy({ ...integration, id, isBuiltIn: true }, new Map(), env)
          .allowPrivateHosts,
      ).toEqual([]);
      expect(
        integrationHttpPolicy(
          { ...integration, id, isBuiltIn: true },
          new Map([
            [serviceId, { serviceId, enabled: true, url: `http://openmapx-${serviceId}:4100` }],
          ]),
          env,
        ).allowPrivateHosts,
      ).toEqual([`openmapx-${serviceId}`]);
    },
  );

  it("uses the OTP endpoint as entered", () => {
    const otp = {
      ...integration,
      id: "transit-otp",
      isBuiltIn: true,
      manifest: manifest("transit-otp"),
      config: { endpoint: "https://planner.example/api", endpointAuthorization: "secret" },
    };
    expect(endpointSources(otp)).toEqual({ otp: "setting" });
    expect(integrationHttpPolicy(otp, new Map(), {})).toMatchObject({
      engineOrigins: ["https://planner.example"],
      managedOrigins: ["https://planner.example"],
      authorization: { origin: "https://planner.example", value: "secret" },
    });
  });

  it("grants no implicit localhost access to unconfigured OTP", () => {
    const otp = {
      ...integration,
      id: "transit-otp",
      manifest: manifest("transit-otp"),
      isBuiltIn: true,
    };
    expect(integrationHttpPolicy(otp, new Map(), {})).toMatchObject({
      allowPrivateHosts: [],
      engineOrigins: [],
    });
    expect(endpointSources(otp)).toBeUndefined();
  });

  it("retains the local Data Manager default for routing", () => {
    const id = "routing";
    expect(
      integrationHttpPolicy({ ...integration, id, isBuiltIn: true }, new Map(), {})
        .allowPrivateHosts,
    ).toContain("localhost");
  });

  it("recognizes only the configured built-in bucket and never grants another port or sibling", () => {
    const target = {
      ...integration,
      id: "backup-target-s3",
      isBuiltIn: true,
      config: { endpoint: "https://objects.example", bucket: "backups" },
    };
    const allows = (raw: string) => isBackupDestination(target, new URL(raw));
    expect(allows("https://backups.objects.example/item")).toBe(true);
    expect(allows("https://objects.example/backups?list-type=2")).toBe(true);
    expect(allows("https://objects.example/backups-old/file")).toBe(false);
    expect(allows("https://other.objects.example/file")).toBe(false);
    expect(allows("https://backups.objects.example:9443/file")).toBe(false);
    target.config.endpoint = "http://minio:9000";
    expect(allows("http://minio:9000/backups/item")).toBe(true);
    expect(allows("http://backups.minio:9000/item")).toBe(false);
    target.isBuiltIn = false;
    expect(allows("http://minio:9000/backups/item")).toBe(false);
  });

  it("admits a private MinIO endpoint for the S3 backup target only through its endpoint key", () => {
    const minio = { endpoint: "http://minio:9000", bucket: "backups" };
    expect(
      integrationHttpPolicy(
        {
          ...integration,
          id: "backup-target-s3",
          manifest: manifest("backup-target-s3"),
          isBuiltIn: true,
          config: minio,
        },
        new Map(),
        {},
      ).engineOrigins,
    ).toEqual(["http://minio:9000"]);
    expect(
      integrationHttpPolicy(
        {
          ...integration,
          id: "backup-target-s3",
          manifest: manifest("backup-target-s3"),
          isBuiltIn: true,
          config: { region: "http://other-private", bucket: "http://bucket-host" },
        },
        new Map(),
        {},
      ).engineOrigins,
    ).toEqual([]);
    expect(
      integrationHttpPolicy(
        { ...integration, id: "backup-target-other", isBuiltIn: true, config: minio },
        new Map(),
        {},
      ).engineOrigins,
    ).toEqual([]);
  });

  it("does not turn a wildcard hostname setting into a private-host allowance", () => {
    const policy = integrationHttpPolicy(
      {
        ...integration,
        id: "routing-valhalla",
        isBuiltIn: true,
        config: { endpoint: "http://*.corp/" },
      },
      new Map(),
      {},
    );
    expect(policy.allowPrivateHosts).toEqual([]);
  });
});

describe("remote engine configuration", () => {
  const osrm = {
    id: "routing-osrm",
    manifest: manifest("routing-osrm"),
    isBuiltIn: true,
    config: { endpointAuthorization: "Bearer fixture" },
  };
  it.each([
    "http://localhost:5000",
    "http://127.0.0.2",
    "http://10.1.2.3",
    "http://192.168.0.1",
    "http://172.31.0.1",
    "http://[::1]",
    "http://[fd00::1]",
    "https://osrm.example",
  ])("accepts %s", (endpoint) => {
    expect(
      integrationHttpPolicy(osrm, new Map(), { OSRM_URL: endpoint }).authorization?.origin,
    ).toBe(new URL(endpoint).origin);
  });
  it.each([
    "http://198.51.100.1",
    "http://osrm.example",
    "http://172.32.0.1",
    "http://[2001:db8::1]",
    "http://169.254.169.254",
    "https://169.254.169.254",
    "https://[fd00:ec2::254]",
    "https://[fe80::1]",
    "https://user:secret@example.com",
  ])("refuses an unsafe URL at save and activation for %s", (endpoint) => {
    expect(engineConfigurationError(osrm, { endpoint })).toMatch(/HTTPS|credentials/);
    expect(
      integrationHttpPolicy(osrm, new Map(), { OSRM_URL: endpoint }).authorization,
    ).toBeUndefined();
  });
  it("updates private destinations and credentials when the Photon service selection changes", () => {
    const policy = integrationHttpPolicy(
      {
        id: "geocoding-photon",
        isBuiltIn: true,
        manifest: manifest("geocoding-photon"),
        config: {
          endpoint: "https://remote.example",
          endpointAuthorization: "Bearer fixture",
        },
      },
      new Map([["photon", { serviceId: "photon", enabled: true, url: "http://local-photon" }]]),
      {},
    );
    try {
      expect(policy.allowPrivateHosts).toEqual(["local-photon"]);
      expect(policy.authorization).toBeUndefined();
      setPhotonServices({ photon: null, tachyon: "http://local-tachyon" });
      expect(policy.allowPrivateHosts).toEqual(["local-tachyon"]);
      expect(policy.engineOrigins).toEqual([]);
      expect(policy.authorization).toBeUndefined();
      setPhotonServices({ photon: null, tachyon: null });
      expect(policy.engineOrigins).toEqual(["https://remote.example"]);
      expect(policy.authorization?.origin).toBe("https://remote.example");
      setPhotonServices({ photon: "http://replacement", tachyon: null });
      expect(policy.allowPrivateHosts).toEqual(["replacement"]);
      expect(policy.engineOrigins).toEqual([]);
      expect(policy.authorization).toBeUndefined();
    } finally {
      setPhotonServices(null);
    }
  });
  it("keeps a leftover secret off service and public default origins", () => {
    const services = new Map([
      ["osrm", { enabled: true, serviceId: "osrm", url: "http://openmapx-osrm:5000" }],
    ]);
    expect(
      integrationHttpPolicy(osrm, services, { OSRM_URL: "https://router.example" }).authorization,
    ).toBeUndefined();
    expect(
      integrationHttpPolicy(osrm, new Map(), { OSRM_URL: "https://router.project-osrm.org" })
        .authorization,
    ).toBeUndefined();
    expect(integrationHttpPolicy(osrm, new Map(), {}).authorization).toBeUndefined();
  });
  it("does not ask for a provider key without a Valhalla endpoint", () => {
    vi.stubEnv("VALHALLA_URL", "");
    try {
      const valhalla = { ...osrm, id: "routing-valhalla", manifest: manifest("routing-valhalla") };
      expect(requiredCredentials(valhalla, [{ key: "apiKey" }])).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("does not trust a hosted Valhalla origin with a private engine token", () => {
    const valhalla = {
      ...osrm,
      id: "routing-valhalla",
      manifest: manifest("routing-valhalla"),
      config: { ...osrm.config, endpoint: "https://api.stadiamaps.com", apiKey: "key" },
    };
    const policy = integrationHttpPolicy(valhalla, new Map(), {});
    expect(policy.authorization).toBeUndefined();
    expect(policy.engineOrigins).toEqual([]);
  });
  it("keeps the endpoint secret optional, and the Stadia key specific to Stadia", () => {
    const statuses = [{ key: "endpointAuthorization" }, { key: "apiKey" }];
    expect(requiredCredentials(osrm, statuses.slice(0, 1))).toEqual([]);
    const valhalla = { ...osrm, id: "routing-valhalla", manifest: manifest("routing-valhalla") };
    expect(
      requiredCredentials(
        { ...valhalla, config: { endpoint: "https://router.example" } },
        statuses,
      ),
    ).toEqual([]);
    expect(
      requiredCredentials(
        { ...valhalla, config: { endpoint: "https://api.stadiamaps.com" } },
        statuses,
      ),
    ).toEqual([{ key: "apiKey" }]);
  });
  it("reports only the winning source, without the URL or secret", () => {
    vi.stubEnv("OSRM_URL", "");
    try {
      expect(endpointSources(osrm)).toBeUndefined();
      vi.stubEnv("OSRM_URL", "https://operator.example");
      expect(endpointSources(osrm)).toEqual({ osrm: "operator" });
      const configured = {
        ...osrm,
        config: {
          ...osrm.config,
          endpoint: "https://setting.example",
        },
      };
      expect(endpointSources(configured)).toEqual({ osrm: "setting" });
      expect(
        endpointSources({
          ...configured,
          resolvedServices: { osrm: { enabled: true, url: "http://local" } },
        }),
      ).toEqual({ osrm: "service" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("switches private geocoding authority without sending operator credentials to geors", () => {
  const policy = integrationHttpPolicy(
    {
      id: "geocoding-nominatim",
      isBuiltIn: true,
      manifest: manifest("geocoding-nominatim"),
      config: {
        endpoint: "https://operator.test",
        endpointAuthorization: "Bearer secret",
      },
    },
    new Map(),
  );
  try {
    expect(policy.authorization?.value).toBe("Bearer secret");
    setNominatimServices({ geors: "enabled", nominatim: "http://other" });
    expect(policy.authorization).toBeUndefined();
    expect(policy.engineOrigins).toEqual(["http://openmapx-geors:2322"]);
    expect(policy.allowPrivateHosts).toEqual([]);
    setNominatimServices({ geors: "blocked", nominatim: null });
    expect(policy.engineOrigins).toEqual([]);
    expect(policy.authorization).toBeUndefined();
    setNominatimServices({ geors: "off", nominatim: null });
    expect(policy.authorization?.value).toBe("Bearer secret");
  } finally {
    setNominatimServices(null);
  }
});

it("cannot grant private geors access through a stale or forged service binding", () => {
  const services = new Map([
    ["geors", { serviceId: "geors", enabled: true, url: "http://old-host" }],
  ]);
  const geocoding = {
    id: "geocoding",
    isBuiltIn: true,
    manifest: manifest("geocoding"),
    config: {},
  };
  const policy = integrationHttpPolicy(geocoding, services);
  const untrusted = integrationHttpPolicy({ ...geocoding, isBuiltIn: false }, services);
  try {
    expect(policy.allowPrivateHosts).toEqual([]);
    setNominatimServices({ geors: "enabled", nominatim: null });
    expect(policy.allowPrivateHosts).toEqual([]);
    expect(policy.engineOrigins).toEqual(["http://openmapx-geors:2322"]);
    expect(untrusted.engineOrigins).toEqual([]);
    expect(untrusted.allowPrivateHosts).toEqual([]);
  } finally {
    setNominatimServices(null);
  }
});

it("ignores unusable Nominatim settings while local and validates them again on opt-out", () => {
  try {
    setNominatimServices({ geors: "enabled", nominatim: null });
    const policy = integrationHttpPolicy(
      {
        id: "geocoding",
        isBuiltIn: true,
        manifest: manifest("geocoding"),
        config: {
          nominatimUrl: "https://operator.test",
          endpointAuthorization: "line\nbreak",
        },
      },
      new Map(),
    );
    expect(policy.configurationError).toBeUndefined();
    expect(policy.engineOrigins).toEqual(["http://openmapx-geors:2322"]);
    setNominatimServices({ geors: "off", nominatim: null });
    expect(policy.configurationError).toMatch(/authorization/);
  } finally {
    setNominatimServices(null);
  }
});
