import { describe, expect, it } from "vitest";
import {
  assessUsageRights,
  type CoveragePolygon,
  coverageAreaOfPoints,
  evaluateCapabilityCandidates,
  evaluateFreshness,
  isValidWgs84Bounds,
  relateCoverage,
  relateRegions,
  relateRouteCoverage,
  rightsEvidenceSchema,
  streamEvidenceSchema,
} from "../index";
import { GERMANY_OUTLINE } from "./germany-outline";

const now = Date.parse("2026-09-10T12:00:00.000Z");

describe("coverage region semantics", () => {
  it("handles dateline crossing boxes without treating them as invalid", () => {
    const selected = {
      key: "extract:pacific",
      bounds: [170, -10, -170, 10] as const,
    };
    expect(isValidWgs84Bounds(selected.bounds)).toBe(true);
    expect(
      relateRegions(selected, {
        keys: [],
        bounds: [175, -5, -175, 5],
      }).relation,
    ).toBe("intersects");
    expect(
      relateRegions(selected, {
        keys: [],
        bounds: [0, -5, 10, 5],
      }).relation,
    ).toBe("disjoint");
  });

  it("uses geometry for nested extracts with different IDs", () => {
    expect(
      relateRegions(
        { key: "extract:city", bounds: [10, 50, 11, 51] },
        { keys: ["extract:country"], bounds: [5, 47, 16, 55] },
      ).relation,
    ).toBe("contains");
  });

  it("prefers an explicit known region association over geometry", () => {
    expect(
      relateRegions(
        { key: "extract:de", bounds: [5, 47, 16, 55] },
        { keys: ["extract:de"], bounds: [0, 0, 1, 1] },
      ),
    ).toEqual({ relation: "exact", reason: "key" });
  });

  it("does not infer disjointness from different extract IDs", () => {
    expect(relateRegions({ key: "extract:de" }, { keys: ["extract:at"] })).toEqual({
      relation: "unknown",
      reason: "unknown",
    });
    expect(relateRegions({ key: "extract:de" }, { keys: ["country:DE"] }).relation).toBe("unknown");
  });
});

describe("a request area against a provider's coverage", () => {
  const germany = GERMANY_OUTLINE;
  const square = (west: number, south: number, east: number, north: number): [number, number][] => [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ];
  it("includes each side of an outer ring", () => {
    const coverage = [{ outer: [square(0, 0, 10, 10)], exclusions: [] }];
    expect(
      relateRouteCoverage(coverage, [
        [0, 5],
        [5, 10],
        [10, 5],
        [5, 0],
      ]),
    ).toBe("covered");
    expect(relateCoverage(coverage, [0, 0, 10, 10])).toBe("covered");
  });
  it("detects a crossing even when no corner or boundary vertex is inside", () => {
    const strip = [{ outer: [square(4, 0, 6, 10)], exclusions: [] }];
    expect(relateCoverage(strip, [3, 3, 7, 7])).toBe("partial");
    const diagonal: CoveragePolygon = {
      outer: [
        [
          [0, 0],
          [10, 10],
          [10, 9],
          [0, 0],
        ],
      ],
      exclusions: [],
    };
    expect(relateCoverage([diagonal], [3, 4, 7, 6])).toBe("partial");
    expect(relateCoverage([diagonal], [3, 7, 6, 9])).toBe("not-covered");
  });
  it("still checks a covered box edge coinciding with part of an exclusion", () => {
    const polygon = { outer: [square(0, 0, 10, 10)], exclusions: [square(4, 2, 6, 4)] };
    expect(relateCoverage([polygon], [3, 4, 7, 7])).toBe("partial");
  });
  it("detects an exclusion with all vertices touching the viewport edges", () => {
    const polygon: CoveragePolygon = {
      outer: [square(0, 0, 10, 10)],
      exclusions: [
        [
          [4, 5],
          [5, 6],
          [6, 5],
          [5, 4],
          [4, 5],
        ],
      ],
    };
    expect(relateCoverage([polygon], [4, 4, 6, 6])).toBe("partial");
  });
  const fiji: CoveragePolygon = {
    outer: [square(177, -21, 180, -12), square(-180, -21, -178, -12)],
    exclusions: [],
  };

  it("checks each straight leg, including a dateline crossing and a detour around a hole", () => {
    expect(
      relateRouteCoverage(
        [fiji],
        [
          [179, -18],
          [-179, -18],
        ],
      ),
    ).toBe("covered");
    const coverage = [{ outer: [square(0, 0, 10, 10)], exclusions: [square(4, 4, 4.001, 6)] }];
    expect(
      relateRouteCoverage(coverage, [
        [1, 5],
        [9, 5],
      ]),
    ).toBe("partial");
    expect(
      relateRouteCoverage(coverage, [
        [1, 5],
        [4, 2],
        [9, 5],
      ]),
    ).toBe("covered");
    expect(
      relateRouteCoverage(undefined, [
        [1, 5],
        [9, 5],
      ]),
    ).toBe("unknown");
  });

  it("answers covered, partial and not covered for boxes and points", () => {
    expect(relateCoverage([germany], [13.3, 52.5, 13.5, 52.6])).toBe("covered");
    expect(relateCoverage([germany], [14.5, 52.5, 15.5, 52.6])).toBe("partial");
    expect(relateCoverage([germany], [139.6, 35.6, 139.8, 35.75])).toBe("not-covered");
    expect(relateCoverage([germany], [13.4, 52.5])).toBe("covered");
    expect(relateCoverage([germany], [139.76, 35.68])).toBe("not-covered");
  });

  it("follows the boundary, not its bounding box: Prague is not covered by Germany", () => {
    expect(relateCoverage([germany], [14.42, 50.08])).toBe("not-covered");
    expect(relateCoverage([germany], [14.3, 50.0, 14.6, 50.15])).toBe("not-covered");
  });

  it("is partial when the boundary reaches into a box whose corners are all inside", () => {
    const notch: CoveragePolygon = {
      outer: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [5.5, 10],
          [5, 5],
          [4.5, 10],
          [0, 10],
          [0, 0],
        ],
      ],
      exclusions: [],
    };
    expect(relateCoverage([notch], [4, 4, 6, 6])).toBe("partial");
  });

  it("leaves out what an exclusion ring cuts away", () => {
    const holed: CoveragePolygon = {
      outer: [square(0, 0, 10, 10)],
      exclusions: [square(4, 4, 6, 6)],
    } as CoveragePolygon;
    expect(relateCoverage([holed], [5, 5])).toBe("not-covered");
    expect(relateCoverage([holed], [4.5, 4.5, 5.5, 5.5])).toBe("not-covered");
    expect(relateCoverage([holed], [1, 1])).toBe("covered");
  });

  it("covers an area one of several boundaries holds, across the antimeridian too", () => {
    expect(relateCoverage([germany, fiji], [179.5, -18])).toBe("covered");
    expect(relateCoverage([fiji], [179, -18.2, -179, -18])).toBe("covered");
    expect(relateCoverage([fiji], [170, -18])).toBe("not-covered");
  });

  it("does not know without a coverage, an area, or with an invalid one", () => {
    expect(relateCoverage(undefined, [13.4, 52.5])).toBe("unknown");
    expect(relateCoverage([], [13.4, 52.5])).toBe("unknown");
    expect(relateCoverage([germany], undefined)).toBe("unknown");
    expect(relateCoverage([germany], [13.4, 95])).toBe("unknown");
  });

  it("takes the area of several points as their box, or the one point", () => {
    expect(coverageAreaOfPoints([])).toBeUndefined();
    expect(coverageAreaOfPoints([[13.4, 52.5]])).toEqual([13.4, 52.5]);
    expect(
      coverageAreaOfPoints([
        [13.4, 52.5],
        [13.6, 52.4],
      ]),
    ).toEqual([13.4, 52.4, 13.6, 52.5]);
    const meridian = coverageAreaOfPoints([
      [13.4, 52.5],
      [13.4, 52.6],
    ]);
    expect(relateCoverage([germany], meridian)).toBe("covered");
  });
});

describe("coverage freshness semantics", () => {
  const base = {
    now,
    lastSuccessfulCheckAt: "2026-09-10T11:00:00.000Z",
    lastSuccessfullyCheckedVersion: "v1",
    activeVersion: "v1",
    presence: "present" as const,
    policy: { staleAt: "2026-09-10T13:00:00.000Z", expiresAt: null },
  };

  it("returns each upcoming boundary in order", () => {
    const policy = { staleAt: "2026-09-10T13:00:00.000Z", expiresAt: "2026-09-10T14:00:00.000Z" };
    expect(evaluateFreshness({ ...base, policy }).deadline).toBe(policy.staleAt);
    expect(evaluateFreshness({ ...base, policy, now: Date.parse(policy.staleAt) })).toMatchObject({
      status: "stale",
      deadline: policy.expiresAt,
    });
    expect(evaluateFreshness({ ...base, policy, now: Date.parse(policy.expiresAt) })).toMatchObject(
      { status: "expired", deadline: null },
    );
  });

  it("classifies the exact stale deadline as stale", () => {
    expect(
      evaluateFreshness({
        ...base,
        policy: { staleAt: "2026-09-10T12:00:00.000Z", expiresAt: null },
      }).status,
    ).toBe("stale");
  });

  it("does not turn a failed or unversioned observation into current data", () => {
    expect(
      evaluateFreshness({
        ...base,
        lastSuccessfullyCheckedVersion: null,
      }).status,
    ).toBe("unknown");
    expect(
      evaluateFreshness({
        ...base,
        lastSuccessfulCheckAt: null,
      }).reasons,
    ).toContain("no_publication_evidence");
  });

  it("rejects a future evidence timestamp beyond clock tolerance", () => {
    expect(
      evaluateFreshness({
        ...base,
        lastSuccessfulCheckAt: "2026-09-10T13:00:00.000Z",
      }),
    ).toMatchObject({ status: "unknown", reasons: ["clock_invalid"] });
  });

  it("keeps a successful empty observation valid", () => {
    expect(evaluateFreshness({ ...base, presence: "empty" })).toMatchObject({
      status: "current",
      reasons: ["empty_observation"],
    });
  });
});

describe("coverage capability and rights precedence", () => {
  const candidate = {
    id: "provider-a",
    providerId: "provider-a",
    enabled: true,
    operationSupported: true as const,
    binding: "not-required" as const,
    runtime: "up" as const,
    presence: "present" as const,
    regionRelation: "exact" as const,
    freshness: "current" as const,
    freshnessUsable: true,
    requiredEvidenceKeys: ["evidence-a"],
    reasons: [],
  };

  it("uses operational, limited, unknown, then unavailable precedence", () => {
    expect(
      evaluateCapabilityCandidates({
        operationId: "pois.search",
        domain: "pois",
        candidates: [
          { ...candidate, id: "unavailable", enabled: false },
          { ...candidate, id: "limited", regionRelation: "intersects" },
          { ...candidate, id: "operational" },
        ],
      }).status,
    ).toBe("operational");
    expect(
      evaluateCapabilityCandidates({
        operationId: "pois.search",
        domain: "pois",
        candidates: [{ ...candidate, regionRelation: "intersects" }],
      }).status,
    ).toBe("limited");
    expect(
      evaluateCapabilityCandidates({
        operationId: "pois.search",
        domain: "pois",
        candidates: [{ ...candidate, regionRelation: "unknown" }],
      }).status,
    ).toBe("unknown");
  });

  it("requires observed runtime and never borrows facts from an ineligible alternative", () => {
    const evaluate = (
      candidates: Parameters<typeof evaluateCapabilityCandidates>[0]["candidates"],
    ) => evaluateCapabilityCandidates({ operationId: "pois.search", domain: "pois", candidates });
    expect(evaluate([{ ...candidate, runtime: "unknown" }]).status).toBe("unknown");
    expect(evaluate([{ ...candidate, presence: "unknown", runtime: "down" }]).status).toBe(
      "unavailable",
    );
    expect(evaluate([{ ...candidate, freshness: "stale", freshnessUsable: false }]).status).toBe(
      "unavailable",
    );
    expect(
      evaluate([
        { ...candidate, enabled: false },
        { ...candidate, runtime: "degraded", regionRelation: "intersects" },
      ]),
    ).toMatchObject({
      status: "limited",
      runtime: "degraded",
      geographicQualification: "intersects",
    });
  });

  const rights = (key: string, permission: "yes" | "no" | "conditional" | "unknown") => ({
    key,
    qualifiedDatasetKey: `integration:${key}:dataset`,
    owner: { kind: "integration" as const, id: key },
    sourceId: key,
    commercialUse: permission,
    redistribution: { sourceData: permission, derivedData: permission },
    usageConditions: permission === "conditional" ? ["Keep attribution"] : [],
    lineageKnown: true,
  });

  it("keeps mixed rights conservative and preserves conditions", () => {
    expect(
      assessUsageRights([rights("yes", "yes"), rights("missing", "unknown")], "commercial"),
    ).toMatchObject({ status: "review-required", reasons: ["rights_unknown"] });
    expect(
      assessUsageRights([rights("conditional", "conditional")], "redistribute-source-data"),
    ).toMatchObject({ status: "conditions-apply", conditions: ["Keep attribution"] });
    expect(assessUsageRights([rights("no", "no"), rights("yes", "yes")], "commercial").status).toBe(
      "not-permitted",
    );
  });
});

describe("coverage wire schema", () => {
  it("rejects unbounded/unknown stream fields at the process boundary", () => {
    const input = {
      key: "key",
      owner: { kind: "service", id: "search" },
      sourceId: "osm",
      stream: "search",
      domain: "addresses",
      observedAt: "2026-09-10T12:00:00.000Z",
      evidenceVersion: 1,
      presence: "present",
      region: { keys: [], basis: "unknown", relation: "unknown" },
      publication: { version: null, publishedAt: null, active: null },
      attempt: { at: null, outcome: "unknown" },
      lastSuccessfulCheckAt: null,
      lastSuccessfullyCheckedVersion: null,
      upstreamAsOf: null,
      expiresAt: null,
      policy: { basis: "manual", staleAt: null, version: "1", provenance: "test" },
      freshness: "unknown",
      reasons: [],
      unexpected: true,
    };
    const { unexpected: _unexpected, ...valid } = input;
    expect(streamEvidenceSchema.safeParse(valid).success).toBe(true);
    const result = streamEvidenceSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ code: "unrecognized_keys", keys: ["unexpected"] }),
    );
  });

  it("accepts only credential-free HTTP(S) rights links", () => {
    const baseRights = {
      key: "rights:owner:source",
      qualifiedDatasetKey: "owner:source",
      owner: { kind: "integration" as const, id: "owner" },
      sourceId: "source",
      commercialUse: "unknown" as const,
      redistribution: { sourceData: "unknown" as const, derivedData: "unknown" as const },
      usageConditions: [],
      lineageKnown: true,
    };
    expect(
      rightsEvidenceSchema.safeParse({
        ...baseRights,
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Data",
              license: { kind: "unknown", url: "https://example.test/license" },
            },
          ],
        },
        termsUrl: "http://example.test/terms",
        reviewedAt: "2026-09-10",
      }).success,
    ).toBe(true);
    expect(
      rightsEvidenceSchema.safeParse({
        ...baseRights,
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Data",
              license: { kind: "unknown", url: "https://example.test/license?token=secret" },
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      rightsEvidenceSchema.safeParse({ ...baseRights, termsUrl: "javascript:alert(1)" }).success,
    ).toBe(false);
  });
});
