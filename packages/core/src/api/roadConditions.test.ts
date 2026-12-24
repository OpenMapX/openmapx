import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, apiClient } from "./client";
import {
  fetchRoadConditionsWithStatus,
  fetchRouteFlow,
  roadConditionFeatureToEvent,
} from "./roadConditions";

/** The least a transported situation needs to read back: id, classification, validity. */
const minimal = (properties: Record<string, unknown> = {}) => ({
  id: "status:1",
  kind: "roadworks",
  type: "works",
  validity: { status: "active" },
  ...properties,
});

const point = { type: "Point" as const, coordinates: [13.4, 52.5] };

describe("fetchRoadConditionsWithStatus", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("returns parsed events with an explicit success status", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      features: [{ geometry: point, properties: minimal() }],
    } as never);

    await expect(fetchRoadConditionsWithStatus([13, 52, 14, 53])).resolves.toMatchObject({
      ok: true,
      events: [{ id: "status:1", kind: "roadworks", type: "works" }],
    });
  });

  it("tells an instance without a source from one that did not answer", async () => {
    const read = (payload: unknown) => {
      vi.spyOn(apiClient, "get").mockRejectedValue(new ApiClientError(503, payload, null));
      return fetchRoadConditionsWithStatus([13, 52, 14, 53]);
    };
    await expect(read({ error: "none", code: "NO_SOURCE" })).resolves.toEqual({
      ok: false,
      events: [],
      noSource: true,
    });
    await expect(read({ error: "failed" })).resolves.toEqual({ ok: false, events: [] });
  });

  it("returns a failed status without throwing when the request fails (transport throw)", async () => {
    vi.spyOn(apiClient, "get").mockRejectedValue(new Error("network"));

    await expect(fetchRoadConditionsWithStatus([13, 52, 14, 53])).resolves.toEqual({
      ok: false,
      events: [],
    });
  });

  it("reports a genuine empty successful aggregation as ok: true with zero events", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      type: "FeatureCollection",
      features: [],
    } as never);

    await expect(fetchRoadConditionsWithStatus([13, 52, 14, 53])).resolves.toEqual({
      ok: true,
      events: [],
    });
  });

  it("passes partial results through without implying complete coverage", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      type: "FeatureCollection",
      features: [{ geometry: point, properties: minimal() }],
      partial: true,
    } as never);
    expect(await fetchRoadConditionsWithStatus([13, 52, 14, 53])).toMatchObject({
      partial: true,
      events: [{ id: "status:1" }],
    });
  });
  it("passes on that the server's reply cap left situations out", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      type: "FeatureCollection",
      features: [{ geometry: point, properties: minimal() }],
      truncated: true,
    } as never);

    await expect(fetchRoadConditionsWithStatus([13, 52, 14, 53])).resolves.toMatchObject({
      ok: true,
      events: [{ id: "status:1" }],
      truncated: true,
    });
  });

  it.each([null, { features: "nope" }])("rejects malformed feature collection %j", async (body) => {
    vi.spyOn(apiClient, "get").mockResolvedValue(body as never);

    await expect(fetchRoadConditionsWithStatus([13, 52, 14, 53])).resolves.toEqual({
      ok: false,
      events: [],
    });
  });

  it("forwards an abort signal without serializing it as a query parameter", async () => {
    const spy = vi.spyOn(apiClient, "get").mockResolvedValue({ features: [] } as never);
    const controller = new AbortController();

    await fetchRoadConditionsWithStatus([13, 52, 14, 53], { signal: controller.signal });

    expect(spy).toHaveBeenCalledWith(
      "/api/integrations/road-conditions/events",
      { bbox: "13,52,14,53" },
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it("accepts a reply above the client's 8 MiB default through the transport", async () => {
    // 3,000 situations of about 4 KiB each: the server's cap at a size the
    // OpenConditions display read can return for a long route's box.
    const features = Array.from({ length: 3000 }, (_, i) => ({
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: Array.from({ length: 160 }, (_, j) => [9.1234567 + j / 1000, 50.1234567]),
      },
      properties: minimal({ id: `status:${i}` }),
    }));
    const body = { type: "FeatureCollection", features };
    expect(JSON.stringify(body).length).toBeGreaterThan(8 * 1024 * 1024);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(body)),
    );
    try {
      const result = await fetchRoadConditionsWithStatus([5, 47, 15, 55]);
      expect(result.ok).toBe(true);
      expect(result.events).toHaveLength(3000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serializes the bbox + filters and parses the FeatureCollection to events", async () => {
    const spy = vi.spyOn(apiClient, "get").mockResolvedValue({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: point,
          properties: {
            id: "oc:situation:nl-ndw:1",
            source: "nl-ndw",
            provider: "road-conditions-openconditions",
            kind: "incident",
            type: "accident",
            severity: { label: "major", level: 4 },
            certainty: "observed",
            temporality: "live",
            planned: false,
            headline: [{ lang: "nl", text: "Ongeval op A1" }],
            description: [{ lang: "nl", text: "Twee auto's" }],
            groupId: "SITUATION_1",
            validity: { status: "active", start: "2026-09-11T08:00:00Z" },
            effects: [],
            origin: "feed",
            attribution: {
              provider: "NDW",
              licensing: licensingFromDeclaration("CC0-1.0", undefined),
              sourceId: "ndw-parent",
              notice: "Required publisher notice",
            },
            fetchedAt: "2026-09-11T08:01:00Z",
          },
        },
      ],
    } as never);

    const { events: out } = await fetchRoadConditionsWithStatus([13.39, 52.49, 13.41, 52.51], {
      kinds: ["incident", "roadworks"],
      types: ["accident"],
      minSeverity: "moderate",
    });

    expect(spy).toHaveBeenCalledWith(
      "/api/integrations/road-conditions/events",
      expect.objectContaining({
        bbox: "13.39,52.49,13.41,52.51",
        kinds: "incident,roadworks",
        types: "accident",
        minSeverity: "moderate",
      }),
      expect.anything(),
    );
    expect(out).toEqual([
      {
        id: "oc:situation:nl-ndw:1",
        source: "nl-ndw",
        provider: "road-conditions-openconditions",
        groupId: "SITUATION_1",
        kind: "incident",
        type: "accident",
        severity: { label: "major", level: 4 },
        certainty: "observed",
        temporality: "live",
        planned: false,
        headline: [{ lang: "nl", text: "Ongeval op A1" }],
        description: [{ lang: "nl", text: "Twee auto's" }],
        geometry: point,
        validity: { status: "active", start: "2026-09-11T08:00:00Z" },
        effects: [],
        origin: "feed",
        attribution: {
          provider: "NDW",
          licensing: licensingFromDeclaration("CC0-1.0", undefined),
          sourceId: "ndw-parent",
          notice: "Required publisher notice",
        },
        fetchedAt: "2026-09-11T08:01:00Z",
      },
    ]);
  });

  it("sends horizonDays only when set", async () => {
    const spy = vi.spyOn(apiClient, "get").mockResolvedValue({ features: [] } as never);

    await fetchRoadConditionsWithStatus([0, 0, 1, 1], { horizonDays: 7 });
    expect(spy).toHaveBeenLastCalledWith(
      "/api/integrations/road-conditions/events",
      expect.objectContaining({ horizonDays: "7" }),
      expect.anything(),
    );

    // `0` means "active now" — a falsy value that must still be sent.
    await fetchRoadConditionsWithStatus([0, 0, 1, 1], { horizonDays: 0 });
    expect(spy).toHaveBeenLastCalledWith(
      "/api/integrations/road-conditions/events",
      expect.objectContaining({ horizonDays: "0" }),
      expect.anything(),
    );

    await fetchRoadConditionsWithStatus([0, 0, 1, 1]);
    expect(spy).toHaveBeenLastCalledWith(
      "/api/integrations/road-conditions/events",
      expect.not.objectContaining({ horizonDays: expect.anything() }),
      expect.anything(),
    );
  });

  it("drops features without an id, geometry, classification or readable validity", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({
      features: [
        { geometry: point, properties: minimal({ id: undefined }) },
        { geometry: null, properties: minimal({ id: "x" }) },
        { geometry: point, properties: minimal({ id: "no-kind", kind: undefined }) },
        { geometry: point, properties: minimal({ id: "no-type", type: "" }) },
        { geometry: point, properties: minimal({ id: "no-validity", validity: undefined }) },
        { geometry: point, properties: minimal({ id: "bad-validity", validity: { status: "x" } }) },
        { geometry: point, properties: minimal({ id: "kept" }) },
      ],
    } as never);
    const { events: out } = await fetchRoadConditionsWithStatus([0, 0, 1, 1]);
    expect(out.map((e) => e.id)).toEqual(["kept"]);
  });
});

describe("roadConditionFeatureToEvent", () => {
  const read = (properties: Record<string, unknown>) =>
    roadConditionFeatureToEvent({ geometry: point, properties: minimal(properties) });

  it("reads unknown or missing enumerations conservatively", () => {
    expect(
      read({ severity: { label: "high" }, certainty: "sure", temporality: "soon", origin: "x" }),
    ).toMatchObject({
      severity: { label: "unknown" },
      certainty: "unknown",
      temporality: "live",
      planned: false,
      // An origin the host does not know never routes on its own.
      origin: "crowd",
      effects: [],
      attribution: { provider: "" },
      fetchedAt: "",
    });
  });

  it("keeps a declared no-impact severity apart from a missing one", () => {
    expect(read({ severity: { label: "none" } })?.severity).toEqual({ label: "none" });
    expect(read({})?.severity).toEqual({ label: "unknown" });
  });

  it("carries timing, freshness, evidence and the publisher's texts through", () => {
    const event = read({
      source: "de-autobahn",
      temporality: "scheduled",
      planned: true,
      headline: [
        { lang: "de", text: "Baustelle" },
        { lang: "en", text: "Roadworks" },
        { lang: 3, text: "dropped" },
      ],
      validity: {
        status: "planned",
        start: "2026-10-05T06:00:00Z",
        end: "2026-10-09T18:00:00Z",
        periods: [{ startTime: "06:00", duration: "PT12H", scheduleTimezone: "Europe/Berlin" }],
      },
      origin: "crowd",
      evidence: { state: "corroborated", confidenceScore: 0.8, routingEligible: false },
      updatedAt: "2026-10-01T10:00:00Z",
      fetchedAt: "2026-10-01T10:01:00Z",
      expiresAt: "2026-10-01T10:11:00Z",
    });
    expect(event).toMatchObject({
      temporality: "scheduled",
      planned: true,
      headline: [
        { lang: "de", text: "Baustelle" },
        { lang: "en", text: "Roadworks" },
      ],
      validity: {
        status: "planned",
        start: "2026-10-05T06:00:00Z",
        periods: [{ startTime: "06:00", duration: "PT12H", scheduleTimezone: "Europe/Berlin" }],
      },
      origin: "crowd",
      evidence: { state: "corroborated", confidenceScore: 0.8, routingEligible: false },
      updatedAt: "2026-10-01T10:00:00Z",
      fetchedAt: "2026-10-01T10:01:00Z",
      expiresAt: "2026-10-01T10:11:00Z",
      // Missing recorded attribution stays unknown; a source ID is not a publisher receipt.
      attribution: { provider: "" },
    });
  });

  it("validates effects one by one, keeping an unreadable one as unsupported evidence", () => {
    const event = read({
      effects: [
        {
          id: "r1/delay",
          kind: "delay",
          v: 1,
          applicability: { kind: "all" },
          compliance: "unknown",
          normalization: "complete",
          delay: { value: 900, unit: "s" },
        },
        { id: "r1/teleport", kind: "teleport", v: 1 },
        "garbage",
      ],
    });
    expect(event?.effects).toEqual([
      expect.objectContaining({ id: "r1/delay", kind: "delay", delay: { value: 900, unit: "s" } }),
      expect.objectContaining({
        id: "r1/teleport",
        kind: "unsupported",
        applicability: { kind: "unknown" },
        normalization: "unsupported",
      }),
      expect.objectContaining({ id: "effects[2]", kind: "unsupported" }),
    ]);
  });

  it("keeps only well-typed road and direction fields", () => {
    const event = read({
      roads: [
        { ref: "A1", name: [{ lang: "de", text: "Hansalinie" }], class: "motorway", from: 5 },
        { name: "not localized" },
        "A2",
      ],
      direction: { value: "positive", compass: "N", text: 7 },
    });
    expect(event?.roads).toEqual([
      { ref: "A1", name: [{ lang: "de", text: "Hansalinie" }], class: "motorway" },
    ]);
    expect(event?.direction).toEqual({ value: "positive", compass: "N" });
    expect(
      read({
        direction: {
          value: "negative",
          basis: "geometry",
          bearingDeg: 45,
          loop: "inner",
          toward: "Utrecht",
          text: "richting Utrecht",
        },
      })?.direction,
    ).toEqual({
      value: "negative",
      basis: "geometry",
      bearingDeg: 45,
      loop: "inner",
      toward: "Utrecht",
      text: "richting Utrecht",
    });
    expect(read({ direction: { value: "both", bearingDeg: "45" } })?.direction).toEqual({
      value: "both",
    });
    expect(read({ roads: [{ name: "x" }], direction: { compass: "N" } })).not.toHaveProperty(
      "roads",
    );
    expect(read({ direction: { compass: "N" } })).not.toHaveProperty("direction");
  });

  it("carries routing evidence keyed by effect id, and nothing for display reads", () => {
    const evidence = { "r1/closure": { schema_version: 2, effect_id: "r1/closure" } };
    expect(read({ routingEvidence: evidence })?.routingEvidence).toEqual(evidence);
    expect(read({})).not.toHaveProperty("routingEvidence");
    expect(read({ routingEvidence: [] })).not.toHaveProperty("routingEvidence");
  });
});

describe("fetchRouteFlow", () => {
  it("keys the spans by the submitted route id", async () => {
    const post = vi.spyOn(apiClient, "post").mockResolvedValue({
      routes: [
        {
          id: "r0",
          spans: [{ startMeters: 10, endMeters: 90, los: "queuing", confidence: "measured" }],
        },
      ],
    });
    const signal = new AbortController().signal;
    const result = await fetchRouteFlow(
      [
        {
          id: "r0",
          geometry: [
            [8, 50],
            [8, 50.01],
          ],
        },
      ],
      { signal },
    );
    expect(result).toEqual({
      r0: [{ startMeters: 10, endMeters: 90, los: "queuing", confidence: "measured" }],
    });
    expect(post).toHaveBeenCalledExactlyOnceWith(
      "/api/integrations/road-conditions/flow-along-route",
      {
        routes: [
          {
            id: "r0",
            geometry: [
              [8, 50],
              [8, 50.01],
            ],
          },
        ],
      },
      { signal },
    );
    post.mockRestore();
  });

  it("returns an empty map on any failure — traffic must never break the route", async () => {
    const post = vi.spyOn(apiClient, "post").mockRejectedValue(new Error("boom"));
    expect(
      await fetchRouteFlow([
        {
          id: "r0",
          geometry: [
            [8, 50],
            [8, 50.01],
          ],
        },
      ]),
    ).toEqual({});
    post.mockRestore();
  });

  it("skips the request entirely when there is nothing to ask about", async () => {
    const post = vi.spyOn(apiClient, "post");
    expect(await fetchRouteFlow([])).toEqual({});
    expect(post).not.toHaveBeenCalled();
    post.mockRestore();
  });
});
