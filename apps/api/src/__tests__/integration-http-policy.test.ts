import { describe, expect, it } from "vitest";
import { integrationHttpPolicy } from "../utils/integration-http-policy";

const integration = { id: "community-weather", isBuiltIn: false, manifest: {}, config: {} };

describe("integration HTTP private-host policy", () => {
  it("allows only the integration's own enabled resolved requirements", () => {
    expect(
      integrationHttpPolicy(
        integration,
        new Map([
          ["engine", { enabled: true, url: "http://own-engine:8000" }],
          ["disabled", { enabled: false, url: "http://disabled-engine" }],
        ]),
        {},
      ).allowPrivateHosts,
    ).toEqual(["own-engine"]);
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
    ["openconditions", "OPENCONDITIONS_URL"],
    ["crowd-reports", "OPENCONDITIONS_CONTRIBUTIONS_URL"],
  ])("retains the operator endpoint for %s / %s", (id, key) => {
    expect(
      integrationHttpPolicy({ ...integration, id, isBuiltIn: true }, new Map(), {
        [key]: "http://configured-private:4000",
      }).allowPrivateHosts,
    ).toContain("configured-private");
  });

  it.each(["routing", "crowd-reports", "transit-otp"])(
    "retains the explicit local default for %s",
    (id) => {
      expect(
        integrationHttpPolicy({ ...integration, id, isBuiltIn: true }, new Map(), {})
          .allowPrivateHosts,
      ).toContain("localhost");
    },
  );
});
