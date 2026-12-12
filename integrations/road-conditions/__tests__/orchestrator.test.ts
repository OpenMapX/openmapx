import { createHash } from "node:crypto";
import type { BBox } from "@openmapx/core";
import {
  effectiveProviderOrder,
  type HostIntegrationContext,
  type LoadedIntegration,
} from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import { aggregateRoadConditions, aggregateRoadFlow, collectProviders } from "../orchestrator.js";
import type { RoadConditionEvent, RoadConditionsProvider, RoadFlowSegment } from "../types.js";
import { situation, text } from "./fixtures.js";

const BBOX: BBox = [13.39, 52.49, 13.41, 52.51];

function ev(
  over: Partial<RoadConditionEvent> & Pick<RoadConditionEvent, "id">,
): RoadConditionEvent {
  return situation({
    source: "s",
    provider: "",
    geometry: { type: "Point", coordinates: [13.4, 52.5] },
    ...over,
  });
}

/** A situation starting at `start`, otherwise live. */
const startingAt = (start: string): Pick<RoadConditionEvent, "validity"> => ({
  validity: { status: "active", start },
});

function provider(
  id: string,
  getEvents: RoadConditionsProvider["getEvents"],
): RoadConditionsProvider {
  return { id, getEvents };
}

/** Distinct points so the cross-provider dedupe doesn't collapse the fixtures. */
function pt(lon: number): RoadConditionEvent["geometry"] {
  return { type: "Point", coordinates: [lon, 52.5] };
}

function seg(over: Partial<RoadFlowSegment> & Pick<RoadFlowSegment, "id">): RoadFlowSegment {
  return {
    geometry: {
      type: "LineString",
      coordinates: [
        [13.4, 52.5],
        [13.41, 52.51],
      ],
    },
    los: "heavy",
    confidence: "measured",
    direction: "f",
    ...over,
  };
}

function flowProvider(
  id: string,
  getFlow: NonNullable<RoadConditionsProvider["getFlow"]>,
): RoadConditionsProvider {
  return { id, getEvents: async () => [], getFlow };
}

function ctxWith(
  providers: RoadConditionsProvider[],
  opts?: { disallowed?: string[]; order?: string[] },
): HostIntegrationContext {
  const list = providers.map((p) => ({
    id: p.id,
    providers: new Map<string, RoadConditionsProvider[]>([["road-conditions", [p]]]),
  }));
  return {
    getProviderOrder: (domain: string) => (domain === "road-conditions" ? (opts?.order ?? []) : []),
    getIntegrationsByDomain: () => list,
    getDisallowedSourceIds: opts?.disallowed ? async () => new Set(opts.disallowed) : undefined,
    log: { warn() {}, error() {}, info() {}, debug() {} },
  } as unknown as HostIntegrationContext;
}

describe("collectProviders", () => {
  it("flattens providers across all road-conditions integrations", () => {
    const ctx = ctxWith([provider("a", async () => []), provider("b", async () => [])]);
    expect(collectProviders(ctx).map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("merges road conditions in the operator's order", async () => {
    const providers = ["a", "b", "c"].map((id) =>
      provider(id, async () => [ev({ id: "same", headline: text(`from ${id}`) })]),
    );
    const served = await aggregateRoadConditions(ctxWith(providers, { order: ["b"] }), BBOX);
    expect(served.map((event) => [event.id, event.provider])).toEqual([["same", "b"]]);
    expect(
      collectProviders(ctxWith(providers, { order: ["c", "ghost"] })).map((p) => p.id),
    ).toEqual(["c", "a", "b"]);
    const unordered = await aggregateRoadConditions(ctxWith(providers), BBOX);
    expect(unordered.map((event) => event.provider)).toEqual(["a"]);
  });

  it("serves, fingerprints and lists the same order", () => {
    const integrations = ["a", "b", "c"].map((id) => ({
      id: `road-${id}`,
      config: {},
      manifest: { id: `road-${id}`, domains: ["road-conditions"] },
      providers: new Map([["road-conditions", [provider(id, async () => [])]]]),
    })) as unknown as LoadedIntegration[];
    const order = ["road-c", "ghost"];
    const ctx = createMockIntegrationContext({ providerOrder: { "road-conditions": order } });
    ctx.getIntegrationsByDomain = (domain) => (domain === "road-conditions" ? integrations : []);
    const served = collectProviders(ctx).map((p) => p.id);
    expect(served).toEqual(["c", "a", "b"]);
    expect(
      effectiveProviderOrder(order, integrations, "road-conditions").map((e) => e.integrationId),
    ).toEqual(served.map((id) => `road-${id}`));
    expect(ctx.getProviderOrderFingerprint("road-conditions")).toBe(
      createHash("sha256")
        .update(JSON.stringify(served.map((id) => [`road-${id}`, id])))
        .digest("hex")
        .slice(0, 16),
    );
  });
});

describe("aggregateRoadConditions", () => {
  it("merges events from all providers and tolerates one throwing", async () => {
    const ctx = ctxWith([
      provider("good", async () => [
        ev({
          id: "1",
          headline: text("Accident on A1"),
          geometry: { type: "Point", coordinates: [13.4, 52.5] },
        }),
        ev({
          id: "2",
          kind: "roadworks",
          type: "works",
          headline: text("Roadworks on A2"),
          geometry: { type: "Point", coordinates: [13.405, 52.505] },
        }),
      ]),
      provider("bad", async () => {
        throw new Error("upstream down");
      }),
    ]);
    const out = await aggregateRoadConditions(ctx, BBOX);
    expect(out.map((e) => e.id).sort()).toEqual(["1", "2"]);
  });

  it("fails when every provider failed, instead of answering a clear road", async () => {
    const down = async (): Promise<RoadConditionEvent[]> => {
      throw new Error("upstream down");
    };
    await expect(
      aggregateRoadConditions(ctxWith([provider("a", down), provider("b", down)]), BBOX),
    ).rejects.toThrow("every road conditions provider failed");
    await expect(
      aggregateRoadFlow(
        ctxWith([
          flowProvider("a", async () => {
            throw new Error("upstream down");
          }),
        ]),
        BBOX,
        undefined,
        new Set<string>(),
      ),
    ).rejects.toThrow("every road flow provider failed");
  });

  it("stamps the producing integration id when the event has no provider", async () => {
    const ctx = ctxWith([
      provider("road-conditions-openconditions", async () => [ev({ id: "1" })]),
    ]);
    const out = await aggregateRoadConditions(ctx, BBOX);
    expect(out[0]?.provider).toBe("road-conditions-openconditions");
  });

  it("filters out events whose source is disallowed by the data-use policy", async () => {
    const ctx = ctxWith(
      [
        provider("p", async () => [
          ev({ id: "1", source: "ndw" }),
          ev({ id: "2", source: "greyfeed" }),
        ]),
      ],
      { disallowed: ["greyfeed"] },
    );
    const out = await aggregateRoadConditions(ctx, BBOX);
    expect(out.map((e) => e.source)).toEqual(["ndw"]);
  });

  it("filters out situations whose routing evidence names a disallowed source", async () => {
    const evidence = (sourceId: string, childSourceId: string | null) =>
      ({
        source_id: sourceId,
        child_source_id: childSourceId,
      }) as NonNullable<RoadConditionEvent["routingEvidence"]>[string];
    const ctx = ctxWith(
      [
        provider("p", async () => [
          ev({ id: "1", source: "ndw", routingEvidence: { e: evidence("ndw", null) } }),
          ev({
            id: "2",
            source: "child",
            geometry: pt(13.401),
            routingEvidence: { e: evidence("greyfeed", "child") },
          }),
          ev({
            id: "3",
            source: "ok",
            geometry: pt(13.402),
            routingEvidence: { e: evidence("parent", "greyfeed") },
          }),
        ]),
      ],
      { disallowed: ["greyfeed"] },
    );
    const out = await aggregateRoadConditions(ctx, BBOX);
    expect(out.map((e) => e.id)).toEqual(["1"]);
  });

  it("post-filters kinds, excluded kinds, types and the severity threshold", async () => {
    const ctx = ctxWith([
      provider("ignores-opts", async () => [
        ev({ id: "accident", severity: { label: "critical" }, geometry: pt(13.4) }),
        ev({
          id: "works",
          kind: "roadworks",
          type: "works",
          severity: { label: "minor" },
          geometry: pt(13.401),
        }),
        ev({
          id: "closure",
          kind: "closure",
          type: "closure",
          severity: { label: "unknown" },
          geometry: pt(13.402),
        }),
        ev({
          id: "cleared",
          kind: "congestion",
          type: "congestion",
          severity: { label: "none" },
          geometry: pt(13.403),
        }),
      ]),
    ]);
    const ids = async (query: Parameters<typeof aggregateRoadConditions>[2]) =>
      (await aggregateRoadConditions(ctx, BBOX, query)).map((e) => e.id).sort();
    expect(await ids({ kinds: ["roadworks"] })).toEqual(["works"]);
    expect(await ids({ excludeKinds: ["roadworks", "closure", "congestion"] })).toEqual([
      "accident",
    ]);
    // Bare type codes, AND-ed with kinds, as OpenConditions filters them.
    expect(await ids({ types: ["accident"] })).toEqual(["accident"]);
    expect(await ids({ types: ["incident.accident"] })).toEqual([]);
    expect(await ids({ kinds: ["incident"], types: ["accident"] })).toEqual(["accident"]);
    expect(await ids({ kinds: ["closure"], types: ["accident"] })).toEqual([]);
    expect(await ids({ kinds: ["closure", "incident"], types: ["accident", "closure"] })).toEqual([
      "accident",
      "closure",
    ]);
    // `none` and `unknown` rank below every stated impact, so any threshold hides them.
    expect(await ids({})).toEqual(["accident", "cleared", "closure", "works"]);
    expect(await ids({ minSeverity: "minor" })).toEqual(["accident", "works"]);
    expect(await ids({ minSeverity: "major" })).toEqual(["accident"]);
  });

  it("dedupes near-identical events across providers", async () => {
    const ctx = ctxWith([
      provider("oc", async () => [
        ev({
          id: "oc:1",
          geometry: { type: "Point", coordinates: [13.4, 52.5] },
          headline: text("Accident on the A1 northbound"),
          updatedAt: "2026-06-01T00:00:00Z",
        }),
      ]),
      provider("tt", async () => [
        ev({
          id: "tt:9",
          geometry: { type: "Point", coordinates: [13.4004, 52.5001] },
          headline: text("Accident A1 northbound"),
          updatedAt: "2026-06-02T00:00:00Z",
        }),
      ]),
    ]);
    const out = await aggregateRoadConditions(ctx, BBOX);
    expect(out).toHaveLength(1);
  });

  it("skips providers whose coverage bbox does not intersect the query", async () => {
    let called = false;
    const farProvider: RoadConditionsProvider = {
      id: "far",
      coverage: { bbox: [100, 10, 101, 11] },
      getEvents: async () => {
        called = true;
        return [ev({ id: "x" })];
      },
    };
    const ctx = ctxWith([farProvider]);
    const out = await aggregateRoadConditions(ctx, BBOX);
    expect(called).toBe(false);
    expect(out).toEqual([]);
  });

  it("post-filters events outside the horizon, for providers that ignore the option", async () => {
    const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
    // This provider deliberately ignores `opts` — the guarantee has to hold
    // regardless of whether a provider pushed the filter down.
    const ctx = ctxWith([
      provider("ignores-opts", async () => [
        ev({ id: "now", ...startingAt(inDays(-1)), geometry: pt(13.4) }),
        ev({ id: "soon", ...startingAt(inDays(2)), geometry: pt(13.401) }),
        ev({ id: "later", ...startingAt(inDays(10)), geometry: pt(13.402) }),
      ]),
    ]);

    const week = await aggregateRoadConditions(ctx, BBOX, { horizonDays: 7 });
    expect(week.map((e) => e.id).sort()).toEqual(["now", "soon"]);

    const activeOnly = await aggregateRoadConditions(ctx, BBOX, { horizonDays: 0 });
    expect(activeOnly.map((e) => e.id)).toEqual(["now"]);

    const unfiltered = await aggregateRoadConditions(ctx, BBOX);
    expect(unfiltered.map((e) => e.id).sort()).toEqual(["later", "now", "soon"]);
  });

  it("keeps situations with a missing or unparseable start at any horizon", async () => {
    const ctx = ctxWith([
      provider("p", async () => [
        ev({ id: "no-start", geometry: pt(13.4) }),
        ev({ id: "junk-start", ...startingAt("not a date"), geometry: pt(13.402) }),
      ]),
    ]);
    const out = await aggregateRoadConditions(ctx, BBOX, { horizonDays: 0 });
    expect(out.map((e) => e.id).sort()).toEqual(["junk-start", "no-start"]);
  });

  it("forwards horizonDays to providers that do accept it", async () => {
    let seen: number | undefined | "unset" = "unset";
    const ctx = ctxWith([
      provider("p", async (_bbox, opts) => {
        seen = opts?.horizonDays;
        return [];
      }),
    ]);
    await aggregateRoadConditions(ctx, BBOX, { horizonDays: 7 });
    expect(seen).toBe(7);
  });
});

describe("aggregateRoadFlow", () => {
  it("returns segments only from providers implementing getFlow, tagged with provider", async () => {
    const ctx = ctxWith([
      flowProvider("flow-provider", async () => [seg({ id: "1:f" }), seg({ id: "2:f" })]),
      provider("no-flow-provider", async () => []),
    ]);
    const out = await aggregateRoadFlow(ctx, BBOX, undefined, new Set<string>());
    expect(out.map((s) => s.id).sort()).toEqual(["1:f", "2:f"]);
    expect(out.every((s) => s.provider === "flow-provider")).toBe(true);
  });

  it("filters out segments whose source is disallowed by the data-use policy", async () => {
    const ctx = ctxWith([
      flowProvider("p", async () => [
        seg({ id: "1:f", source: "ndw" }),
        seg({ id: "2:f", source: "greyfeed" }),
        seg({
          id: "3:f",
          source: "road-conditions-openconditions",
          currentSpeedKph: 35,
          fieldContributors: {
            geometry: [{ sourceId: "ndw", name: "NDW" }],
            currentSpeedKph: [
              { sourceId: "ndw", name: "NDW" },
              { sourceId: "de-bw-autobahn-flow", name: "Autobahn" },
            ],
          },
        }),
      ]),
    ]);
    const out = await aggregateRoadFlow(
      ctx,
      BBOX,
      undefined,
      new Set(["greyfeed", "de-bw-autobahn-flow"]),
    );
    expect(out.map((s) => s.id)).toEqual(["1:f"]);
  });
});

it("filters at the provider before a denied representative can hide an allowed duplicate", async () => {
  const upstream = provider("oc", async (_bbox, query) =>
    query?.excludedSourceIds?.includes("denied")
      ? [ev({ id: "allowed-copy", source: "allowed" })]
      : [ev({ id: "denied-copy", source: "denied" })],
  );
  const result = await aggregateRoadConditions(
    ctxWith([upstream], { disallowed: ["denied"] }),
    BBOX,
  );
  expect(result.map((event) => event.id)).toEqual(["allowed-copy"]);
});
