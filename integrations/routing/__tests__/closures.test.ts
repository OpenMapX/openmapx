import type { BBox, RoadConditionEvent } from "@openmapx/core";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeClosuresForBbox } from "../closures";
import { boundEvent, effect, roadConditionEvent } from "./support/road-condition";

type RoadConditionsProvider = {
  id: string;
  getEvents: ReturnType<typeof vi.fn>;
  coverage?: unknown;
};

function makeRoadConditionsCtx(
  providers: RoadConditionsProvider[],
  domain = "road-conditions",
  disallowedSourceIds?: Set<string>,
): HostIntegrationContext {
  return {
    getProviderOrder: () => [],
    getIntegrationsByDomain: (d: string) => {
      if (d !== domain) return [];
      return providers.map((p) => ({
        id: p.id,
        providers: new Map<string, unknown[]>([["road-conditions", [p]]]),
      }));
    },
    getRequiredService: () => ({
      serviceId: "data-manager",
      url: "http://data-manager:4000",
      enabled: true,
    }),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    ...(disallowedSourceIds ? { getDisallowedSourceIds: async () => disallowedSourceIds } : {}),
  } as unknown as HostIntegrationContext;
}

const TEST_BBOX: BBox = [-1, 51, 1, 52];

/** A situation that closes its road, at `geometry` unless said otherwise. */
const closureAt = (
  geometry: RoadConditionEvent["geometry"],
  overrides: Partial<RoadConditionEvent> = {},
): RoadConditionEvent => roadConditionEvent({ geometry, ...overrides });

const point = (lng: number, lat: number): RoadConditionEvent["geometry"] => ({
  type: "Point",
  coordinates: [lng, lat],
});

async function run(
  events: RoadConditionEvent[],
  at?: Date,
  mode?: "driving" | "cycling",
  disallowedSourceIds?: Set<string>,
) {
  const getEvents = vi.fn().mockResolvedValue(events);
  const ctx = makeRoadConditionsCtx(
    [{ id: "road-conditions-test", getEvents }],
    "road-conditions",
    disallowedSourceIds,
  );
  return activeClosuresForBbox(ctx, TEST_BBOX, at, mode);
}

describe("activeClosuresForBbox", () => {
  it("asks road-conditions providers in the operator's order", async () => {
    const asked: string[] = [];
    const providers = ["a", "b", "c"].map((id) => ({
      id,
      getEvents: vi.fn(async () => {
        asked.push(id);
        return [];
      }),
    }));
    const ctx = makeRoadConditionsCtx(providers);
    Object.assign(ctx, {
      getProviderOrder: (domain: string) => (domain === "road-conditions" ? ["c"] : []),
    });
    await activeClosuresForBbox(ctx, TEST_BBOX);
    expect(asked).toEqual(["c", "a", "b"]);
  });

  it("reports no provider as unavailable, with nothing to exclude", async () => {
    const ctx = makeRoadConditionsCtx([]);
    const result = await activeClosuresForBbox(ctx, TEST_BBOX);
    expect(result).toMatchObject({
      points: [],
      polygons: [],
      localAccessLines: [],
      hardLines: [],
      roadConditionImpact: { availability: "unavailable", reasons: ["no_road_condition_provider"] },
    });
  });

  it("loads every situation without a severity floor or kind filter", async () => {
    const getEvents = vi.fn().mockResolvedValue([]);
    const ctx = makeRoadConditionsCtx([{ id: "road-conditions-test", getEvents }]);
    await activeClosuresForBbox(ctx, TEST_BBOX);
    expect(getEvents).toHaveBeenCalledWith(TEST_BBOX, {});
  });

  it("asks for what may route, where a provider tells the uses apart", async () => {
    const shown = vi.fn().mockRejectedValue(new Error("asked without a use"));
    const getEventsFor = vi.fn().mockResolvedValue({ events: [boundEvent()] });
    const provider = { id: "road-conditions-test", getEvents: shown, getEventsFor };
    const ctx = makeRoadConditionsCtx([provider], "road-conditions", new Set(["left-out"]));
    const { roadConditionImpact } = await activeClosuresForBbox(ctx, TEST_BBOX);
    expect(getEventsFor.mock.calls).toEqual([
      ["routing", TEST_BBOX, { excludedSourceIds: ["left-out"] }],
    ]);
    expect(roadConditionImpact.availability).toBe("unsupported");

    // A gap in what may route is a provider that could not say, not a clear road.
    getEventsFor.mockResolvedValue({ events: [], partial: "unavailable" });
    const gap = await activeClosuresForBbox(ctx, TEST_BBOX);
    expect(gap.roadConditionImpact).toMatchObject({
      availability: "unavailable",
      reasons: ["road_condition_provider_unavailable"],
    });
  });

  describe("situations without routing evidence", () => {
    it("never turn raw geometry into an exclusion, whatever its shape", async () => {
      const geometries: RoadConditionEvent["geometry"][] = [
        point(0.5, 51.5),
        {
          type: "LineString",
          coordinates: [
            [0.1, 51.1],
            [0.1, 51.1045],
          ],
        },
        {
          type: "Polygon",
          coordinates: [
            [
              [0, 51],
              [0.1, 51],
              [0.1, 51.1],
              [0, 51],
            ],
          ],
        },
      ];
      for (const geometry of geometries) {
        const result = await run([closureAt(geometry)]);
        expect(result).toMatchObject({
          points: [],
          polygons: [],
          localAccessLines: [],
          hardLines: [],
        });
      }
    });

    it("report the road-condition data as unavailable", async () => {
      const result = await run([closureAt(point(0.5, 51.5))]);
      expect(result.roadConditionImpact.availability).toBe("unavailable");
      expect(result.roadConditionImpact.reasons).toEqual(
        expect.arrayContaining(["missing_routing_evidence", "missing_current_evidence"]),
      );
    });

    it("name a failed provider alongside the unavailable data", async () => {
      const bad = vi.fn().mockRejectedValue(new Error("provider down"));
      const ctx = makeRoadConditionsCtx([{ id: "road-conditions-bad", getEvents: bad }]);
      const result = await activeClosuresForBbox(ctx, TEST_BBOX);
      expect(result.roadConditionImpact).toMatchObject({
        availability: "unavailable",
        reasons: ["road_condition_provider_unavailable"],
      });
      expect(ctx.log.warn).toHaveBeenCalled();
    });

    it("are unavailable even when another provider answered", async () => {
      const good = vi.fn().mockResolvedValue([closureAt(point(0.1, 51.1), { source: "good" })]);
      const bad = vi.fn().mockRejectedValue(new Error("provider down"));
      const ctx = makeRoadConditionsCtx([
        { id: "road-conditions-good", getEvents: good },
        { id: "road-conditions-bad", getEvents: bad },
      ]);
      const result = await activeClosuresForBbox(ctx, TEST_BBOX);
      expect(result.points).toEqual([]);
      expect(result.roadConditionImpact.availability).toBe("unavailable");
    });
  });

  describe("graph-bound effects (never projected back onto raw geometry)", () => {
    const now = Date.parse("2026-09-12T12:00:00Z");

    beforeEach(() => {
      vi.useFakeTimers({ now });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const currentEvidence = {
      source_checked_at: new Date(now - 1_000).toISOString(),
      fresh_until: new Date(now + 60_000).toISOString(),
      expires_at: new Date(now + 120_000).toISOString(),
      valid_from: new Date(now - 60_000).toISOString(),
      valid_to: new Date(now + 120_000).toISOString(),
      evaluated_at: new Date(now - 1_000).toISOString(),
    };
    const bound = (
      evidence: Record<string, unknown> = {},
      fx = effect("test:bound/closure"),
      overrides: Partial<RoadConditionEvent> = {},
    ) =>
      boundEvent({ id: "test:bound", geometry: point(0.5, 51.5), ...overrides }, fx, {
        ...currentEvidence,
        ...evidence,
      });

    it("reports evidence as unsupported until the engine proves it applied the traffic", async () => {
      const result = await run([bound()]);
      expect(result.points).toEqual([]);
      expect(result.polygons).toEqual([]);
      expect(result.roadConditionImpact.availability).toBe("unsupported");
    });

    it("keeps unsupported when the same provider also sends a situation without evidence", async () => {
      const unbound = closureAt(point(0.7, 51.7), { id: "test:unbound" });
      const result = await run([bound(), unbound]);
      expect(result.points).toEqual([]);
      expect(result.roadConditionImpact.availability).toBe("unsupported");
      expect(result.roadConditionImpact.reasons).toContain("missing_routing_evidence");
    });

    it.each(["ambiguous", "unresolved", "no_coverage"] as const)(
      "does not point-fallback a closure whose binding is %s",
      async (status) => {
        const result = await run([bound({ binding_status: status })]);
        expect(result.points).toEqual([]);
        expect(result.polygons).toEqual([]);
        expect(result.roadConditionImpact.reasons).toContain("binding_not_routable");
      },
    );

    it("does not point-fallback an effect its provider left without evidence", async () => {
      const event = bound();
      event.effects.push(effect("test:bound/ramp", "closure", { scope: "ramp" }));
      const result = await run([event]);
      expect(result.points).toEqual([]);
      expect(result.roadConditionImpact.reasons).toContain("missing_routing_evidence");
    });

    it("reports the mode when graph routing evidence cannot serve it", async () => {
      const result = await run([bound()], new Date(now), "cycling");
      expect(result.points).toEqual([]);
      expect(result.polygons).toEqual([]);
      expect(result.roadConditionImpact.availability).toBe("unsupported");
      expect(result.roadConditionImpact.reasons).toContain("unsupported_mode");
    });

    it("reports a situation whose source the operator disallowed as no evidence at all", async () => {
      const result = await run(
        [bound({}, effect("test:bound/closure"), { source: "blocked" })],
        undefined,
        undefined,
        new Set(["blocked"]),
      );
      expect(result.hardLines).toEqual([]);
      expect(result.roadConditionImpact.availability).toBe("unavailable");
    });
  });

  describe("closures the engine's shared live traffic applies", () => {
    const now = Date.parse("2026-09-12T12:00:00Z");
    const currentEvidence = {
      source_checked_at: new Date(now - 1_000).toISOString(),
      fresh_until: new Date(now + 60_000).toISOString(),
      expires_at: new Date(now + 120_000).toISOString(),
      valid_from: new Date(now - 60_000).toISOString(),
      valid_to: new Date(now + 120_000).toISOString(),
      evaluated_at: new Date(now - 1_000).toISOString(),
    };
    const lineCoordinates = [
      [0.1, 51.1],
      [0.1001, 51.1001],
    ];
    const line: RoadConditionEvent["geometry"] = {
      type: "LineString",
      coordinates: lineCoordinates,
    };
    const ownCoordinates = [
      [0.3, 51.3],
      [0.3001, 51.3001],
    ];
    const ownLocation = { geometry: { type: "LineString", coordinates: ownCoordinates } };
    const localAccessOnly = { kind: "all" as const, except: [{ usage: "local_access" as const }] };

    beforeEach(() => {
      vi.useFakeTimers({ now });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("hand over a full closure as a hard line", async () => {
      const event = boundEvent(
        { id: "test:hard", geometry: line },
        effect("test:hard/closure"),
        currentEvidence,
      );
      const result = await run([event]);
      expect(result.hardLines).toEqual([lineCoordinates]);
      expect(result.localAccessLines).toEqual([]);
      expect(result.points).toEqual([]);
    });

    it("stay, for a trip that leaves now, while the clock moves on", async () => {
      const hard = boundEvent(
        { id: "test:hard", geometry: line },
        effect("test:hard/closure"),
        currentEvidence,
      );
      const local = boundEvent(
        { id: "test:local", geometry: line },
        effect("test:local/closure", "closure", { applicability: localAccessOnly }),
        { ...currentEvidence, applicability: localAccessOnly },
      );
      // Every look at the clock finds it one millisecond later.
      const Frozen = Date;
      vi.stubGlobal(
        "Date",
        class extends Frozen {
          constructor(...args: [] | [number]) {
            super(...(args.length ? args : [Frozen.now()]));
            if (!args.length) vi.setSystemTime(Frozen.now() + 1);
          }
        },
      );
      try {
        const result = await run([hard, local]);
        expect(result.hardLines).toEqual([lineCoordinates]);
        expect(result.localAccessLines).toEqual([lineCoordinates]);
        expect(result.roadConditionImpact.reasons).not.toContain(
          "unsupported_future_shared_traffic",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("stay when their source was checked while the providers were asked", async () => {
      const getEvents = vi.fn(async () => {
        vi.setSystemTime(now + 2_000);
        return [
          boundEvent({ id: "test:hard", geometry: line }, effect("test:hard/closure"), {
            ...currentEvidence,
            source_checked_at: new Date(now + 1_000).toISOString(),
          }),
        ];
      });
      const ctx = makeRoadConditionsCtx([{ id: "road-conditions-test", getEvents }]);
      const result = await activeClosuresForBbox(ctx, TEST_BBOX);
      expect(result.hardLines).toEqual([lineCoordinates]);
      expect(result.roadConditionImpact.evaluatedAt).toBe(new Date(now + 2_000).toISOString());
    });

    it("hand over a closure open to local access as a local-access line, not a hard one", async () => {
      const event = boundEvent(
        { id: "test:local", geometry: line },
        effect("test:local/closure", "closure", { applicability: localAccessOnly }),
        { ...currentEvidence, applicability: localAccessOnly },
      );
      const result = await run([event]);
      expect(result.localAccessLines).toEqual([lineCoordinates]);
      expect(result.hardLines).toEqual([]);
    });

    it("hand over an effect's own location as its hard line, not its situation's", async () => {
      const event = boundEvent(
        { id: "test:own", geometry: line },
        effect("test:own/closure", "closure", { location: ownLocation }),
        currentEvidence,
      );
      const result = await run([event]);
      expect(result.hardLines).toEqual([ownCoordinates]);
      expect(result.localAccessLines).toEqual([]);
    });

    it("hand over an effect's own location as its local-access line, not its situation's", async () => {
      const event = boundEvent(
        { id: "test:own-local", geometry: line },
        effect("test:own-local/closure", "closure", {
          location: ownLocation,
          applicability: localAccessOnly,
        }),
        { ...currentEvidence, applicability: localAccessOnly },
      );
      const result = await run([event]);
      expect(result.localAccessLines).toEqual([ownCoordinates]);
      expect(result.hardLines).toEqual([]);
    });
  });
});
