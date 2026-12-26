import { describe, expect, it } from "vitest";
import {
  type ContributingRecord,
  contributorsForRecords,
  readCapturedFieldContributors,
  snapshotContributors,
} from "../src/contributors.js";
import {
  annotateLegsWithAttribution,
  extractFeedTags,
  type MotisContributorIndex,
  wrapMotisWithFeedAttribution,
} from "../src/motis-contributors.js";
import {
  decodeMotisLineReference,
  decodeMotisRoutePatternId,
  encodeMotisLineReference,
  encodeMotisRoutePatternId,
} from "../src/motis-route-pattern-id.js";
import type { Attribution } from "../src/types/attribution.js";
import { freshnessNow } from "../src/types/freshness.js";
import { withAttribution } from "../src/types/result.js";
import type { TripItinerary, TripLeg } from "../src/types/transit.js";

// Reference implementation matching the original linear-scan and recursive
// re-walk semantics, used for differential parity checks across all shapes.
function referenceFeedTagFromId(
  id: string | undefined,
  feedTagsByLength: string[],
): string | undefined {
  if (!id || feedTagsByLength.length === 0) return undefined;
  const rest = id.replace(/^(ms:|mo:|mr:)/, "");
  for (const tag of feedTagsByLength) {
    if (rest === tag) return tag;
    if (rest.startsWith(`${tag}_`)) return tag;
  }
  return undefined;
}

function referenceExtractFeedTags(data: unknown, feedTagsByLength: string[]): string[] {
  const tags = new Set<string>();
  const visit = (node: unknown): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    const candidateIds = [
      obj.id,
      obj.stopId,
      obj.tripId,
      obj.routeId,
      ...(Array.isArray(obj.affectedRouteIds) ? obj.affectedRouteIds : []),
      ...(Array.isArray(obj.affectedStopIds) ? obj.affectedStopIds : []),
    ];
    for (const candidate of candidateIds) {
      if (typeof candidate !== "string") continue;
      const pattern = decodeMotisRoutePatternId(candidate);
      if (pattern) {
        for (const routeId of pattern.r) {
          const tag = referenceFeedTagFromId(routeId, feedTagsByLength);
          if (tag) tags.add(tag);
        }
        continue;
      }
      const line = decodeMotisLineReference(candidate);
      if (line) {
        const tag = referenceFeedTagFromId(line.r, feedTagsByLength);
        if (tag) tags.add(tag);
        continue;
      }
      const tag = referenceFeedTagFromId(candidate, feedTagsByLength);
      if (tag) tags.add(tag);
    }
    if (Array.isArray(obj.legs)) visit(obj.legs);
    if (Array.isArray(obj.itineraries)) visit(obj.itineraries);
    if (Array.isArray(obj.stops)) visit(obj.stops);
    if (obj.route) visit(obj.route);
    if (obj.from) visit(obj.from);
    if (obj.to) visit(obj.to);
    if (Array.isArray(obj.intermediateStops)) visit(obj.intermediateStops);
    if (Array.isArray(obj.seeds)) visit(obj.seeds);
    if (obj.stop) visit(obj.stop);
  };
  visit(data);
  return Array.from(tags);
}

function referenceAnnotateLegs(
  legs: TripLeg[],
  index: MotisContributorIndex,
  tagsByLength: string[],
): TripLeg[] {
  return legs.map((originalLeg) => {
    const leg = originalLeg.alternatives?.length
      ? {
          ...originalLeg,
          alternatives: originalLeg.alternatives.map((alt) => ({
            ...alt,
            ...(alt.legs ? { legs: referenceAnnotateLegs(alt.legs, index, tagsByLength) } : {}),
          })),
        }
      : originalLeg;
    const legTags = referenceExtractFeedTags(leg, tagsByLength);
    if (legTags.length === 0) return leg;
    const attributions: Attribution[] = [];
    for (const tag of legTags) {
      const attr = index.getById(tag);
      if (attr) attributions.push(attr);
    }
    if (attributions.length === 0) return leg;
    return {
      ...leg,
      attributions,
      contributors: snapshotContributors(attributions),
    };
  });
}

function referenceAnnotateLegsWithAttribution(
  itineraries: TripItinerary[],
  index: MotisContributorIndex | undefined,
): TripItinerary[] {
  if (!index) return itineraries;
  const tagsByLength = [...index.listMotisFeedTags()].sort((a, b) => b.length - a.length);
  if (tagsByLength.length === 0) return itineraries;
  return itineraries.map((itin) => ({
    ...itin,
    legs: referenceAnnotateLegs(itin.legs, index, tagsByLength),
  }));
}

function referenceWrapMotisWithFeedAttribution<T>(
  data: T,
  index: MotisContributorIndex | undefined,
  isRealtime = false,
) {
  const tagsByLength = index
    ? [...index.listMotisFeedTags()].sort((a, b) => b.length - a.length)
    : [];
  const capture = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(capture);
    if (!node || typeof node !== "object") return node;
    const original = node as Record<string, unknown>;
    const result: Record<string, unknown> = { ...original };
    if (original.fieldContributors !== undefined) {
      result.fieldContributors = readCapturedFieldContributors(original.fieldContributors) ?? {};
    }
    for (const key of [
      "legs",
      "itineraries",
      "alternatives",
      "stops",
      "from",
      "to",
      "route",
      "alerts",
      "remarks",
      "fare",
      "seeds",
      "stop",
    ]) {
      if (original[key] !== undefined) result[key] = capture(original[key]);
    }
    const matched = referenceExtractFeedTags(original, tagsByLength).flatMap(
      (tag) => index?.getById(tag) ?? [],
    );
    result.contributors =
      original.contributors !== undefined
        ? snapshotContributors(original.contributors as Attribution[])
        : snapshotContributors(matched);
    if (typeof original.arrivalSeconds === "number" && original.stop) {
      result.lineageComplete = false;
      result.fieldContributors = {
        lat: snapshotContributors(matched),
        lng: snapshotContributors(matched),
        stop: snapshotContributors(matched),
        arrivalSeconds: [],
      };
    }
    if (
      Array.isArray(original.seeds) ||
      (original.lattice && original.values) ||
      (original.queryTime && Array.isArray(original.results))
    ) {
      result.lineageComplete = false;
    }
    const pattern = typeof original.id === "string" ? decodeMotisRoutePatternId(original.id) : null;
    if (pattern && original.fieldContributors === undefined) {
      const scalar = referenceExtractFeedTags({ routeId: pattern.r[0] }, tagsByLength).flatMap(
        (tag) => index?.getById(tag) ?? [],
      );
      result.fieldContributors = Object.fromEntries(
        ["shortName", "longName", "mode", "color", "textColor", "operatorName"].map((field) => [
          field,
          snapshotContributors(scalar),
        ]),
      );
      (result.fieldContributors as Record<string, Attribution[]>).geometry =
        snapshotContributors(matched);
    }
    return result;
  };
  const captured = capture(data) as T;
  const records = (Array.isArray(captured) ? captured : [captured]) as ContributingRecord[];
  return withAttribution(
    captured,
    contributorsForRecords(records),
    freshnessNow({ hasRealtimeData: isRealtime }),
  );
}

function normalizeFreshness<T extends { freshness: { fetchedAt: string } }>(result: T): T {
  return { ...result, freshness: { ...result.freshness, fetchedAt: "<FIXED>" } };
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

const TAGS = Object.freeze([
  "de",
  "de_DELFI",
  "de_DELFI_v2",
  "ch_SBB",
  "au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains",
  "au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_2026",
  "unindexed_tag",
]) as string[];

const TAGS_SORTED = [...TAGS].sort((a, b) => b.length - a.length);

const ATTRS: Record<string, Attribution> = {
  de: deepFreeze({ sourceId: "de", name: "DE Base" }),
  de_DELFI: deepFreeze({
    sourceId: "de_DELFI",
    name: "DELFI Germany",
    publisher: { name: "DELFI e.V.", url: "https://delfi.de/" },
    url: "https://delfi.de/",
  }),
  de_DELFI_v2: deepFreeze({ sourceId: "de_DELFI_v2", name: "DELFI v2" }),
  ch_SBB: deepFreeze({ sourceId: "ch_SBB", name: "SBB Switzerland" }),
  "au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains": deepFreeze({
    sourceId: "au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains",
    name: "Sydney Trains",
  }),
  "au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_2026": deepFreeze({
    sourceId: "au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_2026",
    name: "Sydney Trains 2026",
  }),
};

const frozenIndex: MotisContributorIndex = {
  listMotisFeedTags: () => TAGS,
  getById: (sourceId) => ATTRS[sourceId],
};

describe("motis-contributors prefix disambiguation", () => {
  it("resolves longest underscore-delimited prefix across nested collisions", () => {
    const cases: Array<[string, string[]]> = [
      ["ms:de_stop1", ["de"]],
      ["ms:de", ["de"]],
      ["ms:de_DELFI", ["de_DELFI"]],
      ["mo:de_DELFI_stop1", ["de_DELFI"]],
      ["mr:de_DELFI_v2", ["de_DELFI_v2"]],
      ["ms:de_DELFI_v2_stop1", ["de_DELFI_v2"]],
      // de_DELFI2 must NOT match de_DELFI; it falls back to the shorter `de` boundary
      ["ms:de_DELFI2_stop1", ["de"]],
      ["ms:de_DELFI_", ["de_DELFI"]],
      ["ms:_leading_underscore", []],
      ["ms:unknown_feed_x_1", []],
      [
        "mo:au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_2026_stop42",
        ["au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_2026"],
      ],
      [
        "mo:au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_stop42",
        ["au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains"],
      ],
      ["de_DELFI_bare_id", ["de_DELFI"]],
    ];

    for (const [id, expected] of cases) {
      expect(extractFeedTags({ id }, TAGS_SORTED)).toEqual(expected);
      // Even when tags are passed in unsorted order, Set prefix lookup returns the longest match
      expect(extractFeedTags({ id }, [...TAGS])).toEqual(expected);
      expect(extractFeedTags({ id }, TAGS_SORTED)).toEqual(
        referenceExtractFeedTags({ id }, TAGS_SORTED),
      );
    }
  });

  it("handles mutable tag arrays safely without stale cache hits", () => {
    const mutableTags = ["de"];
    expect(extractFeedTags({ id: "ms:de_DELFI_stop" }, mutableTags)).toEqual(["de"]);
    mutableTags[0] = "de_DELFI";
    expect(extractFeedTags({ id: "ms:de_DELFI_stop" }, mutableTags)).toEqual(["de_DELFI"]);
  });

  it("handles mutable Attribution objects safely across calls", () => {
    const mutableAttr: Attribution = { sourceId: "de_DELFI", name: "Original Name" };
    const mutableIndex: MotisContributorIndex = {
      listMotisFeedTags: () => ["de_DELFI"],
      getById: (id) => (id === "de_DELFI" ? mutableAttr : undefined),
    };
    const first = wrapMotisWithFeedAttribution({ id: "ms:de_DELFI_1" }, mutableIndex);
    mutableAttr.name = "Updated Name";
    const second = wrapMotisWithFeedAttribution({ id: "ms:de_DELFI_1" }, mutableIndex);

    expect(first.attributions[0]?.name).toBe("Original Name");
    expect(second.attributions[0]?.name).toBe("Updated Name");
  });
});

describe("motis-contributors differential parity against reference implementation", () => {
  const tripPlan = {
    from: { name: "Origin", lat: 48.78, lng: 9.18, stopId: "ms:de_origin" },
    to: { name: "Dest", lat: 47.37, lng: 8.54, stopId: "ms:ch_SBB_dest" },
    itineraries: [
      {
        duration: 5400,
        startTime: "2026-05-21T08:00:00Z",
        endTime: "2026-05-21T09:30:00Z",
        transfers: 1,
        walkDistance: 100,
        legs: [
          {
            mode: "rail" as const,
            startTime: "2026-05-21T08:00:00Z",
            endTime: "2026-05-21T08:45:00Z",
            tripId: "ms:de_DELFI_trip1",
            route: { id: "ms:de_DELFI_v2_route1", shortName: "ICE", longName: "" },
            from: { name: "A", lat: 48.78, lng: 9.18, stopId: "ms:de_DELFI_stopA" },
            to: { name: "B", lat: 47.55, lng: 7.59, stopId: "ms:de_stopB" },
            intermediateStops: [
              { name: "Mid1", lat: 48.1, lng: 8.4, stopId: "ms:ch_SBB_mid1" },
              { name: "Mid2", lat: 47.9, lng: 8.1, stopId: "ms:unindexed_tag_mid2" },
            ],
            alerts: [
              {
                id: "ms:alert:1",
                providers: ["ms"],
                severity: "warning" as const,
                title: "Delay",
                affectedRouteIds: [],
                affectedStopIds: ["ms:de_DELFI_v2_alertstop"],
                activePeriods: [],
              },
            ],
            remarks: [{ text: "Note", type: "info" as const, id: "ms:ch_SBB_remark" }],
            geometry: { type: "LineString" as const, coordinates: [] },
            alternatives: [
              {
                startTime: "2026-05-21T08:05:00Z",
                endTime: "2026-05-21T08:50:00Z",
                replaces: { fromLegIndex: 0, toLegIndex: 0 },
                legs: [
                  {
                    mode: "bus" as const,
                    startTime: "2026-05-21T08:05:00Z",
                    endTime: "2026-05-21T08:50:00Z",
                    tripId: "mo:au-nsw_Transport-for-New-South-Wales_gtfs_sydney_trains_2026_alt",
                    from: { name: "A", lat: 48.78, lng: 9.18 },
                    to: { name: "B", lat: 47.55, lng: 7.59 },
                    geometry: { type: "LineString" as const, coordinates: [] },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const shapes: Array<[string, unknown, boolean]> = [
    [
      "TransitStop array with mixed, unknown, and unindexed tags",
      [
        { id: "ms:de_DELFI_1", name: "S1" },
        { id: "ms:de_DELFI_v2_2", name: "S2" },
        { id: "ms:unknown_3", name: "S3" },
        { id: "ms:unindexed_tag_4", name: "S4" },
      ],
      false,
    ],
    [
      "Departure array with route, stopId, tripId, routeId",
      [
        {
          stopId: "ms:de_DELFI_stop",
          tripId: "ms:ch_SBB_trip",
          routeId: "ms:de_route",
          route: { id: "ms:de_DELFI_v2_r", shortName: "S1" },
        },
      ],
      true,
    ],
    [
      "VehiclePosition & VehicleJourney",
      [
        {
          id: "ms:de_DELFI_veh1",
          tripId: "ms:20260521_08:00_0_unmatched",
          stops: [{ stopId: "ms:ch_SBB_s1" }, { stopId: "ms:de_s2" }],
        },
      ],
      true,
    ],
    [
      "Nested TripPlan with alternatives, alerts, remarks, fare, intermediateStops",
      tripPlan,
      false,
    ],
    [
      "TransitReachabilitySurface with seeds",
      {
        queryTime: "2026-05-21T08:00:00Z",
        seeds: [
          { arrivalSeconds: 120, lat: 48.7, lng: 9.1, stop: { id: "ms:de_DELFI_s1" } },
          { arrivalSeconds: 240, lat: 47.3, lng: 8.5, stop: { id: "ms:ch_SBB_s2" } },
          { arrivalSeconds: 360, lat: 48.0, lng: 8.0, stop: { id: "ms:unknown_s3" } },
        ],
      },
      false,
    ],
    [
      "ServiceAlert with line references and affectedStopIds",
      [
        {
          id: "ms:alert:1",
          affectedRouteIds: [encodeMotisLineReference("e1", "de_DELFI_v2_route")],
          affectedStopIds: ["ms:ch_SBB_stop", "ms:de_stop"],
        },
      ],
      true,
    ],
    [
      "Route patterns with multi-feed geometry and pre-existing fieldContributors",
      [
        {
          id: encodeMotisRoutePatternId("e1", 1, ["de_DELFI_r1", "ch_SBB_r2"]),
          shortName: "RE1",
        },
        {
          id: encodeMotisRoutePatternId("e1", 2, ["de_DELFI_r1", "ch_SBB_r2"]),
          shortName: "RE2",
          fieldContributors: { shortName: [{ sourceId: "custom", name: "Custom" }] },
        },
        {
          id: encodeMotisRoutePatternId("e1", 3, []),
          shortName: "EMPTY",
        },
      ],
      false,
    ],
    [
      "Pre-existing contributors and non-array legs/stops edge cases",
      {
        id: "ms:de_parent",
        contributors: [{ sourceId: "pre", name: "Pre-existing" }],
        legs: { id: "ms:ch_SBB_non_array_leg" },
        stops: { id: "ms:de_DELFI_v2_non_array_stop" },
        fare: { id: "ms:de_DELFI_fare" },
      },
      false,
    ],
  ];

  for (const [label, payload, isRealtime] of shapes) {
    it(`matches reference output for ${label}`, () => {
      expect(extractFeedTags(payload, TAGS_SORTED)).toEqual(
        referenceExtractFeedTags(payload, TAGS_SORTED),
      );
      expect(
        normalizeFreshness(wrapMotisWithFeedAttribution(payload, frozenIndex, isRealtime)),
      ).toEqual(
        normalizeFreshness(referenceWrapMotisWithFeedAttribution(payload, frozenIndex, isRealtime)),
      );
    });
  }

  it("matches reference output for empty index, undefined index, and invalid receipts", () => {
    const emptyIndex: MotisContributorIndex = {
      listMotisFeedTags: () => [],
      getById: () => undefined,
    };
    const invalidAttrIndex: MotisContributorIndex = {
      listMotisFeedTags: () => ["de_DELFI", "ch_SBB"],
      getById: (id) =>
        id === "de_DELFI"
          ? ({ sourceId: "de_DELFI", name: "Valid" } as Attribution)
          : ({ sourceId: "ch_SBB", name: "" } as Attribution),
    };

    for (const idx of [undefined, emptyIndex, invalidAttrIndex]) {
      expect(normalizeFreshness(wrapMotisWithFeedAttribution(tripPlan, idx))).toEqual(
        normalizeFreshness(referenceWrapMotisWithFeedAttribution(tripPlan, idx)),
      );
      expect(
        normalizeFreshness(
          wrapMotisWithFeedAttribution(
            { id: encodeMotisRoutePatternId("e1", 1, ["de_DELFI_r1", "ch_SBB_r2"]) },
            idx,
          ),
        ),
      ).toEqual(
        normalizeFreshness(
          referenceWrapMotisWithFeedAttribution(
            { id: encodeMotisRoutePatternId("e1", 1, ["de_DELFI_r1", "ch_SBB_r2"]) },
            idx,
          ),
        ),
      );
      expect(annotateLegsWithAttribution(tripPlan.itineraries, idx)).toEqual(
        referenceAnnotateLegsWithAttribution(tripPlan.itineraries, idx),
      );
    }
  });

  it("matches reference annotateLegsWithAttribution followed by wrapMotisWithFeedAttribution", () => {
    const annotated = annotateLegsWithAttribution(tripPlan.itineraries, frozenIndex);
    const refAnnotated = referenceAnnotateLegsWithAttribution(tripPlan.itineraries, frozenIndex);
    expect(annotated).toEqual(refAnnotated);

    expect(
      normalizeFreshness(
        wrapMotisWithFeedAttribution({ ...tripPlan, itineraries: annotated }, frozenIndex),
      ),
    ).toEqual(
      normalizeFreshness(
        referenceWrapMotisWithFeedAttribution(
          { ...tripPlan, itineraries: refAnnotated },
          frozenIndex,
        ),
      ),
    );
  });
});
