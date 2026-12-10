import { describe, expect, it } from "vitest";
import { integrationHttpPolicy } from "../utils/integration-http-policy";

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

  it.each(["ops-agent", "data-manager", "api", "redis", "postgis", "other-engine"])(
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
    ...[
      "seamarkTileBase",
      "depthWmsUrl",
      "gebcoWmsUrl",
      "noaaWmsUrl",
      "kartverketWmsUrl",
      "harbourApiUrl",
    ].map((key) => ["overlay-nautical", key]),
  ])("retains the configured private endpoint for %s / %s", (id, key) => {
    const policy = integrationHttpPolicy(
      {
        ...integration,
        id,
        isBuiltIn: true,
        config: { [key]: "https://configured-private:8443/path" },
      },
      new Map(),
      {},
    );
    expect(policy.allowPrivateHosts).toContain("configured-private");
    expect(policy.allowPrivateHosts).not.toContain("unrelated-private");
  });

  it.each([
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
    expect(
      integrationHttpPolicy({ ...integration, id, isBuiltIn: true }, new Map(), {
        [key]: "http://configured-private:4000",
      }).allowPrivateHosts,
    ).toContain("configured-private");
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

  it.each(["routing", "transit-otp"])("retains the explicit local default for %s", (id) => {
    expect(
      integrationHttpPolicy({ ...integration, id, isBuiltIn: true }, new Map(), {})
        .allowPrivateHosts,
    ).toContain("localhost");
  });

  it("admits a private MinIO endpoint for the S3 backup target only through its endpoint key", () => {
    const minio = { endpoint: "http://minio:9000", bucket: "backups" };
    expect(
      integrationHttpPolicy(
        { ...integration, id: "backup-target-s3", isBuiltIn: true, config: minio },
        new Map(),
        {},
      ).allowPrivateHosts,
    ).toEqual(["minio"]);
    expect(
      integrationHttpPolicy(
        {
          ...integration,
          id: "backup-target-s3",
          isBuiltIn: true,
          config: { region: "http://other-private", bucket: "http://bucket-host" },
        },
        new Map(),
        {},
      ).allowPrivateHosts,
    ).toEqual([]);
    expect(
      integrationHttpPolicy(
        { ...integration, id: "backup-target-s3", isBuiltIn: false, config: minio },
        new Map(),
        {},
      ).allowPrivateHosts,
    ).toEqual([]);
    expect(
      integrationHttpPolicy(
        { ...integration, id: "backup-target-other", isBuiltIn: true, config: minio },
        new Map(),
        {},
      ).allowPrivateHosts,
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
