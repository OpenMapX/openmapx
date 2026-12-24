import { setup } from "@integrations/road-conditions/index";
import type { RoadFlowSegment } from "@openmapx/core";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import Fastify, { type HTTPMethods, type RouteHandlerMethod } from "fastify";
import { expect, it } from "vitest";

it.each(["queuing", "blocked"] as const)("serializes %s flow and receipts", async (los) => {
  const captured = {
    sourceId: "measurement-a",
    name: "Captured publisher",
    attributionText: "Original mandatory notice",
    publisher: { name: "Original parent" },
    modified: true as const,
  };
  const secondary = {
    sourceId: "measurement-b",
    name: "Second publisher",
    attributionText: "Secondary mandatory notice",
    modified: true as const,
  };
  const primaryFields = { geometry: [], ratio: [captured], los: [], confidence: [captured] };
  const secondaryFields = { geometry: [], ratio: [secondary], los: [], confidence: [secondary] };
  const geometry: [[number, number], [number, number]] = [
    [6, 51],
    [6.01, 51],
  ];
  const segments: RoadFlowSegment[] = [
    {
      id: "s1",
      geometry: { type: "LineString", coordinates: geometry },
      speedRatio: 0.4,
      los,
      confidence: "measured",
      direction: "f",
      source: "flow-provider",
      fieldContributors: primaryFields,
    },
    {
      id: "s2",
      geometry: {
        type: "LineString",
        coordinates: [
          [6.02, 51],
          [6.03, 51],
        ],
      },
      speedRatio: 0.7,
      los: "heavy",
      confidence: "estimated",
      direction: "f",
      source: "flow-provider",
      fieldContributors: secondaryFields,
    },
  ];
  const app = Fastify();
  const provider = {
    id: "flow-provider",
    getEvents: async () => [],
    getFlow: async () => segments,
  };
  setup({
    registerHealthCheck: () => {},
    registerRoute: (
      method: string,
      path: string,
      handler: Parameters<HostIntegrationContext["registerRoute"]>[2],
    ) =>
      app.route({
        method: method as HTTPMethods,
        url: path,
        handler: handler as unknown as RouteHandlerMethod,
      }),
    cache: {
      del: async () => {},
      withCache: async (_key: string, _ttl: number, load: () => Promise<unknown>) => load(),
    },
    getProviderOrder: () => [],
    getIntegrationsByDomain: () => [{ providers: new Map([["road-conditions", [provider]]]) }],
    log: { info() {}, warn() {}, error() {}, debug() {} },
  } as unknown as HostIntegrationContext);
  try {
    const response = await app.inject({ method: "GET", url: "/flow?bbox=5,50,7,52" });
    expect(response.statusCode).toBe(200);
    const features = response.json().features;
    expect(features).toHaveLength(2);
    expect(features[0].properties.los).toBe(los);
    expect(features[0].properties.fieldContributors).toEqual(primaryFields);
    expect(features[1].properties.fieldContributors).toEqual(secondaryFields);
    const route = await app.inject({
      method: "POST",
      url: "/flow-along-route",
      payload: { routes: [{ id: "selected", geometry }] },
    });
    expect(route.statusCode).toBe(200);
    expect(route.json().routes[0].spans).toMatchObject([{ los }]);
    expect(route.json().routes[0].spans[0].fieldContributors).toEqual(primaryFields);
  } finally {
    await app.close();
  }
});
