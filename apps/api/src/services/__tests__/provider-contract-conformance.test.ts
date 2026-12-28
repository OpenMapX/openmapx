import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { TemporalCapabilities, TemporalSupport } from "@openmapx/core";
import {
  assertRealtimeProviderContract,
  assertRideProviderContract,
  assertTransitProviderContract,
  type IntegrationContext,
  type LoadedIntegration,
} from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
// apps/api/src/services/__tests__ → repo root → integrations/
const INTEGRATIONS_DIR = resolve(__dirname, "../../../../../integrations");

// These domains register the four provider kinds checked below. Route
// orchestrators consume providers, ride-partner only stores credentials,
// and the two live catalog loaders have their own fixture-driven checks.
const providerDomains = new Set(["transit", "live-transit", "routing", "ride-hailing"]);
const nonStaticProviders = new Set([
  "routing",
  "transit",
  "overlay-live-transit",
  "ride-hailing",
  "transit-dynamic-registry",
  "ride-gofs",
  "ride-partner",
]);

function offlineProviders() {
  return readdirSync(INTEGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map(
      ({ name }) =>
        JSON.parse(
          readFileSync(join(INTEGRATIONS_DIR, name, "manifest.json"), "utf8"),
        ) as IntegrationContext["manifest"],
    )
    .filter(
      (manifest) =>
        manifest.domains.some((domain: string) => providerDomains.has(domain)) &&
        !nonStaticProviders.has(manifest.id),
    );
}

const SEMANTICS: (keyof TemporalCapabilities)[] = [
  "tripDepartAt",
  "tripArriveBy",
  "dwell",
  "waypointDepartAfter",
  "waypointArriveBy",
  "timeDependentTravel",
];
const LEVELS: TemporalSupport[] = ["native", "emulated", "approximate", "unsupported"];

function assertComplete(label: string, temporal: Partial<TemporalCapabilities>): void {
  for (const semantic of SEMANTICS) {
    const level = temporal[semantic];
    expect(
      LEVELS.includes(level as TemporalSupport),
      `${label}: temporal.${semantic} must be one of ${LEVELS.join(", ")}`,
    ).toBe(true);
  }
  // Claiming a time-dependent semantic while admitting travel time is not
  // time-dependent is self-contradictory, and would label estimated wall clocks
  // as "exact" fidelity.
  if (temporal.timeDependentTravel === "unsupported") {
    for (const semantic of SEMANTICS) {
      if (semantic === "timeDependentTravel") continue;
      expect(
        temporal[semantic],
        `${label}: temporal.${semantic} cannot be "native" while travel time ignores the departure instant`,
      ).not.toBe("native");
    }
  }
}

describe("Provider contract and temporal capability conformance", () => {
  beforeAll(() => {
    vi.stubEnv("OPENMAPX_OVERPASS_TRANSIT_FALLBACK", "true");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("network disabled in provider tests")));
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const providers = offlineProviders();
  it("includes the local Valhalla router", () => {
    expect(providers.map(({ id }) => id)).toContain("routing-valhalla");
  });

  it.each(providers)("$id registers conforming providers", async (manifest) => {
    const dir = manifest.id;
    const ctx = createMockIntegrationContext({
      id: dir,
      manifest,
      config: { clientId: "fixture", apiKey: "fixture" },
      requiredServices: {
        valhalla: "http://valhalla:8002",
        osrm: "http://osrm:5000",
        brouter: "http://brouter:17777",
        otp: "http://otp:8080",
        motis: "http://motis:8080",
      },
    });
    if (dir === "live-transit-siri-sx-ch") {
      const id = "transit-opentransportdata-ch";
      const swiss = {
        id,
        getAlertsForStop: vi.fn(),
        getAlertsForRoute: vi.fn(),
        getAlertsForBbox: vi.fn(),
      };
      ctx.getIntegrationsByDomain = (domain) =>
        domain === "transit"
          ? [{ id, providers: new Map([["transit", [swiss]]]) } as LoadedIntegration]
          : [];
    }
    const mod = await import(pathToFileURL(join(INTEGRATIONS_DIR, dir, "index.ts")).href);
    await mod.setup(ctx);
    const { transit, routing, realtime, ride } = ctx.registered;
    const registrations = { transit, routing, "live-transit": realtime, "ride-hailing": ride };
    for (const [domain, providers] of Object.entries(registrations)) {
      if (manifest.domains.includes(domain)) {
        expect(providers.length, `missing ${domain} provider`).toBeGreaterThan(0);
      }
    }
    if (dir === "routing-valhalla") {
      expect(routing.some((provider) => "temporal" in provider && provider.temporal)).toBe(true);
    }

    for (const provider of transit) {
      assertTransitProviderContract(provider);
    }
    for (const provider of realtime) {
      assertRealtimeProviderContract(provider);
    }
    for (const provider of ride) {
      assertRideProviderContract(provider);
      // Booking and tracking are declared on the contract but implemented by
      // nothing we ship — a partner adapter would be a deliberate, reviewed
      // addition, not something that appears by accident.
      expect(provider.capabilities.booking).toBe(false);
      expect(provider.capabilities.tracking).toBe(false);
      expect(provider.book).toBeUndefined();
      expect(provider.getBooking).toBeUndefined();
      expect(provider.cancelBooking).toBeUndefined();
    }

    for (const provider of routing) {
      const temporal = (provider as { temporal?: Partial<TemporalCapabilities> }).temporal;
      if (!temporal) continue;
      assertComplete(`${dir}/${(provider as { id?: string }).id ?? "routing"}`, temporal);
    }

    for (const provider of transit) {
      const temporal = provider.capabilities.planningFeatures?.temporal;
      if (!temporal) continue;
      assertComplete(`${dir}/${provider.id}`, temporal);
    }
  });
});
