import type { HazardAlert, HazardsProvider } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { type alertsToFeatureCollection, alertToFeature, setup } from "./index.js";

const NOTICE = "Warnings are provided as issued by the national meteorological services.";

function alert(over: Partial<HazardAlert> = {}): HazardAlert {
  return {
    id: "oc:situation:eu-meteoalarm-alerts:2.49.0.0.250.0.ES.1",
    type: "wind",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-4, 40],
          [-3, 40],
          [-3, 41],
          [-4, 40],
        ],
      ],
    },
    event: "Wind",
    headline: "Yellow wind warning",
    description: "Gusts up to 80 km/h.",
    instruction: "Secure loose objects.",
    areaDescription: "Madrid",
    severity: "Moderate",
    urgency: "Expected",
    certainty: "Likely",
    sent: "2026-10-09T06:00:00Z",
    effective: "2026-10-09T07:00:00Z",
    expires: "2026-10-09T18:00:00Z",
    senderName: "AEMET",
    // MeteoAlarm's CAP `web` is the national service's page.
    web: "https://www.aemet.es/en/eltiempo/prediccion/avisos",
    sources: ["eu-meteoalarm-alerts"],
    notices: [NOTICE],
    ...over,
  };
}

interface Sent {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function call(
  path: string,
  providers: HazardsProvider[],
  query: Record<string, string> = {},
) {
  const base = createMockIntegrationContext();
  const ctx = {
    ...base,
    getIntegrationsByDomain: (domain: string) =>
      domain === "hazards"
        ? providers.map((p) => ({ id: p.id, providers: new Map([["hazards", [p]]]) }))
        : [],
  } as unknown as Parameters<typeof setup>[0];
  setup(ctx);
  const route = base.registered.routes.find((r) => r.method === "GET" && r.path === path);
  if (!route) throw new Error(`no ${path} route`);

  const sent: Sent = { status: 200, headers: {}, body: undefined };
  const reply = {
    status(code: number) {
      sent.status = code;
      return reply;
    },
    header(name: string, value: string) {
      sent.headers[name] = value;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return reply;
    },
  };
  await route.handler({ query, params: {}, headers: {} } as never, reply as never);
  return sent;
}

const callEvents = (providers: HazardsProvider[], query?: Record<string, string>) =>
  call("/events", providers, query);

function provider(over: Partial<HazardsProvider> = {}): HazardsProvider {
  return {
    id: "hazards-test",
    coverage: { all: true },
    getAlerts: async () => ({ alerts: [] }),
    getNaturalHazards: async () => ({ hazards: [] }),
    getFirePixels: async () => ({ pixels: [] }),
    getFireDensity: async () => ({ cells: [], sources: [] }),
    ...over,
  };
}

describe("alertToFeature", () => {
  it("carries the notice, the issuer and the issue time", () => {
    const { properties } = alertToFeature(alert());
    expect(properties).toMatchObject({
      title: "Yellow wind warning",
      severity: "Moderate",
      areaDesc: "Madrid",
      source: "eu-meteoalarm-alerts",
      sourceUrl: "https://www.aemet.es/en/eltiempo/prediccion/avisos",
      geometryType: "polygon",
      sent: "2026-10-09T06:00:00Z",
      senderName: "AEMET",
      notices: [NOTICE],
      sources: ["eu-meteoalarm-alerts"],
    });
  });

  it("takes the onset, else the effective time, else the issue time", () => {
    expect(alertToFeature(alert({ onset: "2026-10-09T08:00:00Z" })).properties.onset).toBe(
      "2026-10-09T08:00:00Z",
    );
    expect(alertToFeature(alert()).properties.onset).toBe("2026-10-09T07:00:00Z");
    expect(alertToFeature(alert({ effective: undefined })).properties.onset).toBe(
      "2026-10-09T06:00:00Z",
    );
  });

  it("draws a point alert as a point and falls back to the event for the title", () => {
    const { properties } = alertToFeature(
      alert({ geometry: { type: "Point", coordinates: [1, 2] }, headline: undefined }),
    );
    expect(properties.geometryType).toBe("point");
    expect(properties.title).toBe("Wind");
  });
});

describe("GET /events", () => {
  it("serves the alerts of the provider and names the feed ids it served", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({
      alerts: [alert(), alert({ id: "b", sources: ["de-dwd-alerts"], notices: [] })],
    }));

    const sent = await callEvents([provider({ getAlerts })], { lang: "de" });

    expect(getAlerts).toHaveBeenCalledWith([-180, -90, 180, 90], {
      simplifyDeg: 0.01,
      lang: "de",
    });
    expect(sent.status).toBe(200);
    // The route caches 60 s; the browser must not reuse an answer on top (MeteoAlarm's ten minutes).
    expect(sent.headers["Cache-Control"]).toBe("no-cache");
    const body = sent.body as ReturnType<typeof alertsToFeatureCollection>;
    expect(body.sources).toEqual(["de-dwd-alerts", "eu-meteoalarm-alerts"]);
    expect(body.features[0]?.properties.notices).toEqual([NOTICE]);
    expect(body.features[0]?.properties.senderName).toBe("AEMET");
  });

  it("reads any language other than German as English", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({ alerts: [] }));
    await callEvents([provider({ getAlerts })], { lang: "../etc" });
    await callEvents([provider({ getAlerts })], { lang: "fr" });
    await callEvents([provider({ getAlerts })]);
    await callEvents([provider({ getAlerts })], { lang: "de-AT" });
    expect(getAlerts.mock.calls.map((call) => call[1]?.lang)).toEqual(["en", "en", "en", "de"]);
  });

  it("serves an empty collection when no alert is in effect", async () => {
    const sent = await callEvents([provider()]);
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ type: "FeatureCollection", features: [], sources: [] });
  });

  it("answers 503 when every provider failed", async () => {
    const getAlerts = async () => {
      throw new Error("upstream down");
    };
    const sent = await callEvents([provider({ getAlerts })]);
    expect(sent.status).toBe(503);
    expect(sent.headers["Cache-Control"]).toBe("no-store");
  });

  it("answers 503 when no hazards provider is configured: no source is not no alerts", async () => {
    const sent = await callEvents([]);
    expect(sent.status).toBe(503);
    expect(sent.headers["Cache-Control"]).toBe("no-store");
  });

  it("serves what the others returned when one provider failed", async () => {
    const failing = provider({
      id: "failing",
      getAlerts: async () => {
        throw new Error("upstream down");
      },
    });
    const working = provider({ id: "working", getAlerts: async () => ({ alerts: [alert()] }) });
    const sent = await callEvents([failing, working]);
    expect(sent.status).toBe(200);
    expect((sent.body as { features: unknown[] }).features).toHaveLength(1);
  });
});

describe("GET /at", () => {
  const INSIDE = { lat: "40.2", lng: "-3.3" };

  it("serves the alerts whose area holds the place, without the geometry", async () => {
    const island: HazardAlert["geometry"] = {
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [10, 10],
            [11, 10],
            [11, 11],
            [10, 10],
          ],
        ],
        [
          [
            [-3.4, 40.1],
            [-3.2, 40.1],
            [-3.2, 40.3],
            [-3.4, 40.3],
            [-3.4, 40.1],
          ],
        ],
      ],
    };
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({
      alerts: [
        alert(),
        alert({ id: "island", geometry: island }),
        // Its box holds the place, its area does not.
        alert({
          id: "beside",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-4, 40],
                [-3, 41],
                [-4, 41],
                [-4, 40],
              ],
            ],
          },
        }),
        alert({ id: "point", geometry: { type: "Point", coordinates: [-3.3, 40.2] } }),
      ],
    }));

    const sent = await call("/at", [provider({ getAlerts })], { ...INSIDE, lang: "de" });

    const [bbox, query] = getAlerts.mock.calls[0] ?? [];
    expect(bbox?.map((edge) => Number(edge.toFixed(4)))).toEqual([-3.301, 40.199, -3.299, 40.201]);
    // Full detail: a simplified outline can leave out a place at its edge.
    expect(query).toEqual({ lang: "de" });
    expect(sent.status).toBe(200);
    expect(sent.headers["Cache-Control"]).toBe("no-cache");
    const { alerts } = sent.body as { alerts: HazardAlert[] };
    expect(alerts.map(({ id }) => id)).toEqual([alert().id, "island"]);
    expect(alerts[0]).toMatchObject({ headline: "Yellow wind warning", notices: [NOTICE] });
    expect(alerts[0]).not.toHaveProperty("geometry");
  });

  it("reads a box within the world at its edges", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({ alerts: [] }));
    await call("/at", [provider({ getAlerts })], { lat: "-90", lng: "180" });
    expect(getAlerts).toHaveBeenCalledTimes(1);
    const [west, south, east] = getAlerts.mock.calls[0]?.[0] ?? [];
    expect([west, south, east]).toEqual([179.999, -90, 180]);
  });

  it("tells two places apart that lie on either side of an area's edge", async () => {
    const getAlerts = async () => ({ alerts: [alert()] });
    // A few metres above and below the edge from (-4, 40) to (-3, 41).
    const read = async (lat: string) =>
      (await call("/at", [provider({ getAlerts })], { lat, lng: "-3.5" })).body;
    expect(await read("40.49996")).toMatchObject({ alerts: [{ id: alert().id }] });
    expect(await read("40.50004")).toEqual({ alerts: [] });
  });

  it("refuses coordinates that are missing or out of range", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({ alerts: [] }));
    const queries: Record<string, string>[] = [
      {},
      { lat: "91", lng: "0" },
      { lat: "0", lng: "1x" },
    ];
    for (const query of queries) {
      expect((await call("/at", [provider({ getAlerts })], query)).status).toBe(400);
    }
    expect(getAlerts).not.toHaveBeenCalled();
  });

  it("answers 503 when no provider answered: no answer is not no alerts", async () => {
    const getAlerts = async () => {
      throw new Error("upstream down");
    };
    for (const providers of [[], [provider({ getAlerts })]]) {
      const sent = await call("/at", providers, INSIDE);
      expect(sent.status).toBe(503);
      expect(sent.headers["Cache-Control"]).toBe("no-store");
    }
  });
});

it("says that something may be missing from an answer, and when it may no longer be shown", async () => {
  const expiresAt = "2030-01-01T00:00:00Z";
  const answer = (partial?: "area") =>
    provider({
      getAlerts: async () => ({
        alerts: [alert({ expiresAt })],
        ...(partial ? { partial } : {}),
      }),
    });
  const cut = (await callEvents([answer("area")])).body;
  expect(cut).toMatchObject({ partial: true, features: [{ properties: { expiresAt } }] });
  expect((await callEvents([answer()])).body).not.toHaveProperty("partial");
});
