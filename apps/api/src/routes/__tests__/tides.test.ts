import type { TidesPayload } from "@openmapx/core";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  integrations: [] as { id: string; providers: Map<string, unknown[]> }[],
  gated: new Set<string>(),
}));
vi.mock("../../integration-host", () => ({
  getIntegrationsByDomain: (domain: string) => (domain === "tides" ? host.integrations : []),
}));
vi.mock("../../services/data-use-policy", () => ({
  getGatedIntegrationIds: async () => host.gated,
}));

import { tidesRoute } from "../tides";

function tides(name: string, distanceKm: number, heightSource: TidesPayload["heightSource"]) {
  return {
    station: { id: name, name, lat: 54, lng: 10, distanceKm },
    events: [],
    curve: [],
    datum: "MLLW",
    units: "english",
    heightSource,
  } as unknown as TidesPayload;
}

function integration(id: string, getTides: () => Promise<TidesPayload | null>) {
  return { id, providers: new Map([["tides", [{ id, getTides }]]]) };
}

const app = Fastify();
app.register(tidesRoute, { prefix: "/api" });
const ask = (query = "lat=54&lng=10") => app.inject({ url: `/api/tides?${query}` });

beforeEach(() => {
  host.integrations = [];
  host.gated = new Set();
});
afterEach(() => vi.restoreAllMocks());

it("prefers a prediction to a nearer measurement, then the nearest station", async () => {
  host.integrations = [
    integration("measured", async () => tides("measured", 1, "observation")),
    integration("far", async () => tides("far", 30, "prediction")),
    integration("extension", async () => tides("near", 5, "prediction")),
  ];
  const response = await ask();
  expect(response.statusCode).toBe(200);
  expect(response.json().station.name).toBe("near");
  expect(response.headers["cache-control"]).toBe("private, no-store");
});

it("answers from the providers that are left when others fail or are not allowed", async () => {
  const excluded = vi.fn(async () => tides("excluded", 1, "prediction"));
  host.gated = new Set(["excluded"]);
  host.integrations = [
    integration("excluded", excluded),
    integration("down", async () => {
      throw new Error("timeout");
    }),
    integration("measured", async () => tides("measured", 9, "observation")),
  ];
  expect((await ask()).json().station.name).toBe("measured");
  expect(excluded).not.toHaveBeenCalled();
});

it("tells a place without a station from an outage", async () => {
  expect((await ask()).statusCode).toBe(204);
  host.integrations = [integration("inland", async () => null)];
  expect((await ask()).statusCode).toBe(204);
  host.integrations.push(
    integration("down", async () => {
      throw new Error("timeout");
    }),
  );
  expect((await ask()).statusCode).toBe(502);
});

it.each([
  "lat=91&lng=10",
  "lat=x&lng=10",
  "lat=54abc&lng=10",
  "lat=&lng=10",
  "lng=10",
  "lat=54&lng=181",
])("refuses %s", async (query) => {
  expect((await ask(query)).statusCode).toBe(400);
});
