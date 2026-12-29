import type { BBox } from "@openmapx/core";
import { describe, expect, test, vi } from "vitest";
import type { HazardAlert, HazardsProvider } from "../contracts/hazards-provider.js";
import { createHazardsOrchestrator } from "../hazards-orchestrator";
import { createMockIntegrationContext } from "../testing/index.js";

const ALEUTIANS: BBox = [170, 50, -170, 60];

function alert(id: string, sources = ["us-nws-alerts"]): HazardAlert {
  return {
    id,
    type: "wind",
    geometry: { type: "Point", coordinates: [0, 0] },
    event: "High Wind Warning",
    severity: "Severe",
    urgency: "Expected",
    certainty: "Likely",
    sent: "2026-10-09T00:00:00Z",
    sources,
    notices: [],
  };
}

function provider(over: Partial<HazardsProvider> = {}): HazardsProvider {
  return {
    id: "test",
    coverage: { all: true },
    getAlerts: async () => ({ alerts: [] }),
    getNaturalHazards: async () => ({ hazards: [] }),
    getFirePixels: async () => ({ pixels: [] }),
    getFireDensity: async () => ({ cells: [], sources: [] }),
    ...over,
  };
}

function orchestratorOver(providers: HazardsProvider[], disallowed?: string[]) {
  const ctx = createMockIntegrationContext();
  const host = {
    ...ctx,
    getIntegrationsByDomain: (domain: string) =>
      domain === "hazards"
        ? providers.map((p) => ({ id: p.id, providers: new Map([["hazards", [p]]]) }))
        : [],
    getDisallowedSourceIds: disallowed ? async () => new Set(disallowed) : undefined,
  };
  return createHazardsOrchestrator(
    host as unknown as Parameters<typeof createHazardsOrchestrator>[0],
  );
}

describe("hazards orchestrator", () => {
  test("splits a view across the antimeridian and returns one copy of an item both halves answered", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({
      alerts: [alert("shared"), alert("edge")],
    }));
    const hazards = orchestratorOver([provider({ getAlerts })]);

    const answer = await hazards.alerts(ALEUTIANS);

    expect(getAlerts.mock.calls.map((call) => call[0])).toEqual([
      [170, 50, 180, 60],
      [-180, 50, -170, 60],
    ]);
    expect(answer.alerts.map((a) => a.id)).toEqual(["shared", "edge"]);
  });

  test("an ordinary view is one read", async () => {
    const getAlerts = vi.fn(async () => ({ alerts: [] }));
    await orchestratorOver([provider({ getAlerts })]).alerts([5, 45, 15, 55]);
    expect(getAlerts).toHaveBeenCalledTimes(1);
  });

  test("with no hazards provider, every read is unavailable, not empty", async () => {
    const hazards = orchestratorOver([]);
    expect(await hazards.alerts([-180, -90, 180, 90])).toEqual({
      alerts: [],
      partial: "unavailable",
    });
    expect(await hazards.naturalHazards([-180, -90, 180, 90], { types: ["volcano"] })).toEqual({
      hazards: [],
      partial: "unavailable",
    });
    expect(
      await hazards.firePixels([5, 45, 15, 55], {
        since: "2026-10-08T00:00:00Z",
        instrument: "viirs",
        limit: 10,
      }),
    ).toEqual({ pixels: [], partial: "unavailable" });
    expect(
      await hazards.fireDensity([5, 45, 15, 55], {
        since: "2026-10-08T00:00:00Z",
        instrument: "viirs",
        cellDeg: 1,
      }),
    ).toEqual({ cells: [], sources: [], partial: "unavailable" });
  });

  test("a provider that covers only part of the world leaves the rest unavailable", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({ alerts: [alert("a")] }));
    const europe = provider({ getAlerts, coverage: { bbox: [-25, 34, 45, 72] } });
    const hazards = orchestratorOver([europe]);
    expect(await hazards.alerts([-120, 30, -70, 50])).toEqual({
      alerts: [],
      partial: "unavailable",
    });
    expect((await hazards.alerts([5, 45, 15, 55])).partial).toBeUndefined();
  });

  test("merges the halves' partial reasons, area winning", async () => {
    const getAlerts = vi
      .fn<HazardsProvider["getAlerts"]>()
      .mockResolvedValueOnce({ alerts: [], partial: "unavailable" })
      .mockResolvedValueOnce({ alerts: [], partial: "area" });
    expect((await orchestratorOver([provider({ getAlerts })]).alerts(ALEUTIANS)).partial).toBe(
      "area",
    );
  });

  test("density cells concatenate across the halves and their sources union", async () => {
    const getFireDensity = vi
      .fn<HazardsProvider["getFireDensity"]>()
      .mockResolvedValueOnce({
        cells: [{ point: [175, 55], count: 2, frpSumMW: 3, frpMaxMW: 2 }],
        sources: ["nasa-firms-viirs-fires"],
      })
      .mockResolvedValueOnce({
        cells: [{ point: [-175, 55], count: 1, frpSumMW: 1, frpMaxMW: 1 }],
        sources: ["nasa-firms-viirs-fires", "nasa-firms-modis-fires"],
      });
    const answer = await orchestratorOver([provider({ getFireDensity })]).fireDensity(ALEUTIANS, {
      since: "2026-10-08T00:00:00Z",
      instrument: "viirs",
      cellDeg: 1,
    });

    expect(answer.cells.map((c) => c.point)).toEqual([
      [175, 55],
      [-175, 55],
    ]);
    expect(answer.sources).toEqual(["nasa-firms-viirs-fires", "nasa-firms-modis-fires"]);
  });

  test("drops an alert naming a disallowed source and pushes the exclusion", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({
      alerts: [alert("ok"), alert("gated", ["us-nws-alerts", "eu-meteoalarm-alerts"])],
    }));
    const answer = await orchestratorOver(
      [provider({ getAlerts })],
      ["eu-meteoalarm-alerts"],
    ).alerts([5, 45, 15, 55]);

    expect(answer.alerts.map((a) => a.id)).toEqual(["ok"]);
    expect(getAlerts.mock.calls[0]?.[1]).toEqual({ excludedSourceIds: ["eu-meteoalarm-alerts"] });
  });

  test("passes the language and the other query fields to the providers unchanged", async () => {
    const getAlerts = vi.fn<HazardsProvider["getAlerts"]>(async () => ({ alerts: [] }));
    const getNaturalHazards = vi.fn<HazardsProvider["getNaturalHazards"]>(async () => ({
      hazards: [],
    }));
    const hazards = orchestratorOver([provider({ getAlerts, getNaturalHazards })]);

    await hazards.alerts([5, 45, 15, 55], { lang: "de", simplifyDeg: 0.01 });
    await hazards.naturalHazards([5, 45, 15, 55], { types: ["volcano"], lang: "de-AT" });

    expect(getAlerts.mock.calls[0]?.[1]).toEqual({ lang: "de", simplifyDeg: 0.01 });
    expect(getNaturalHazards.mock.calls[0]?.[1]).toEqual({ types: ["volcano"], lang: "de-AT" });
  });
});

describe("hazard receipts", () => {
  test("duplicates retain the winning record receipt without crediting the discarded supplier", async () => {
    const a = { sourceId: "a", name: "Captured A" };
    const b = { sourceId: "b", name: "Captured B" };
    const hazards = orchestratorOver([
      provider({
        id: "a",
        getAlerts: async () => ({ alerts: [{ ...alert("same", ["a"]), contributors: [a] }] }),
      }),
      provider({
        id: "b",
        getAlerts: async () => ({ alerts: [{ ...alert("same", ["b"]), contributors: [b] }] }),
      }),
    ]);
    const result = await hazards.alerts([0, 0, 1, 1]);
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]?.contributors).toEqual([a]);
    a.name = "Current metadata";
    expect(result.alerts[0]?.contributors?.[0]?.name).toBe("Captured A");
  });

  test("mixed density cells keep their own receipts and legacy cells never inherit collection suppliers", async () => {
    const a = { sourceId: "a", name: "A" };
    const b = { sourceId: "b", name: "B" };
    const cells = [
      {
        point: [0, 0] as [number, number],
        count: 1,
        frpSumMW: 1,
        frpMaxMW: 1,
        sources: ["a"],
        contributors: [a],
      },
      {
        point: [1, 1] as [number, number],
        count: 1,
        frpSumMW: 2,
        frpMaxMW: 2,
        sources: ["b"],
        contributors: [b],
      },
      { point: [2, 2] as [number, number], count: 1, frpSumMW: 3, frpMaxMW: 3 },
    ];
    const hazards = orchestratorOver([
      provider({ getFireDensity: async () => ({ cells, sources: ["a", "b", "offscreen"] }) }),
    ]);
    const result = await hazards.fireDensity([0, 0, 3, 3], {
      since: "2026-10-09",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(result.cells.map((cell) => cell.contributors)).toEqual([[a], [b], []]);
    expect(result.cells.map((cell) => cell.sources)).toEqual([["a"], ["b"], []]);
  });
});

test("filters exact native density suppliers per cell without dropping A-only cells for a globally named B", async () => {
  const a = { sourceId: "parent-a", name: "Captured A" };
  const b = { sourceId: "parent-b", name: "Captured B" };
  const hazards = orchestratorOver(
    [
      provider({
        getFireDensity: async () => ({
          sources: ["child-a", "child-b"],
          cells: [
            {
              point: [0, 0],
              count: 1,
              frpSumMW: 1,
              frpMaxMW: 1,
              sources: ["parent-a"],
              contributors: [a],
              nativeSources: ["child-a"],
            },
            {
              point: [1, 1],
              count: 2,
              frpSumMW: 3,
              frpMaxMW: 2,
              sources: ["parent-a", "parent-b"],
              contributors: [a, b],
              nativeSources: ["child-a", "child-b"],
            },
          ],
        }),
      }),
    ],
    ["child-b"],
  );
  const answer = await hazards.fireDensity([0, 0, 2, 2], {
    since: "2026-10-09",
    instrument: "viirs",
    cellDeg: 1,
  });
  expect(answer.cells).toHaveLength(1);
  expect(answer.cells[0]?.contributors).toEqual([a]);
  expect(answer.sources).toEqual(["child-a"]);
});

describe("batch contributor resolution and density parity", () => {
  test("captures each version of a reused receipt array", async () => {
    const common = { sourceId: "common", name: "Common" };
    const shared = [common];
    const alerts = ["first", "second"].map((id) => ({
      ...alert(id),
      get contributors() {
        shared[1] = { sourceId: id, name: id };
        return shared;
      },
    }));
    const host = orchestratorOver([provider({ getAlerts: async () => ({ alerts }) })]);

    const result = await host.alerts([0, 0, 1, 1]);
    expect(result.alerts.map((item) => item.contributors)).toEqual([
      [common, { sourceId: "first", name: "first" }],
      [common, { sourceId: "second", name: "second" }],
    ]);
  });

  test("captures mutable publisher details even inside a frozen receipt array", async () => {
    const publisher = { name: "" };
    const shared = Object.freeze([Object.freeze({ sourceId: "wind", name: "Wind", publisher })]);
    const alerts = ["first", "second"].map((id) => ({
      ...alert(id),
      get contributors() {
        publisher.name = id;
        return shared;
      },
    }));
    const host = orchestratorOver([provider({ getAlerts: async () => ({ alerts }) })]);

    const result = await host.alerts([0, 0, 1, 1]);
    expect(result.alerts.map((item) => item.contributors?.[0]?.publisher?.name)).toEqual([
      "first",
      "second",
    ]);
  });

  test("resolves undefined contributors via attributionIndex without caching across calls", async () => {
    let version = 1;
    const ctx = createMockIntegrationContext();
    const host = {
      ...ctx,
      attributionIndex: {
        getById: (id: string) =>
          id === "known-a"
            ? { sourceId: "known-a", name: `Known A v${version}` }
            : id === "known-b"
              ? { sourceId: "known-b", name: `Known B v${version}` }
              : undefined,
      },
      getIntegrationsByDomain: (domain: string) =>
        domain === "hazards"
          ? [
              {
                id: "p",
                providers: new Map([
                  [
                    "hazards",
                    [
                      provider({
                        getAlerts: async () => ({
                          alerts: [
                            alert("a1", ["known-a"]),
                            alert("a2", ["known-a"]),
                            alert("a3", ["known-a", "known-b", "known-a", "unknown-c"]),
                            alert("a4", ["unknown-only"]),
                            alert("a5", []),
                          ],
                        }),
                      }),
                    ],
                  ],
                ]),
              },
            ]
          : [],
    };
    const hazards = createHazardsOrchestrator(
      host as unknown as Parameters<typeof createHazardsOrchestrator>[0],
    );

    const first = await hazards.alerts([0, 0, 1, 1]);
    expect(first.alerts.map((a) => a.contributors?.map((c) => c.name))).toEqual([
      ["Known A v1"],
      ["Known A v1"],
      ["Known A v1", "Known B v1"],
      [],
      [],
    ]);
    // Detached contributor arrays per item: mutating one must not affect siblings.
    expect(first.alerts[0]?.contributors).not.toBe(first.alerts[1]?.contributors);
    (first.alerts[0]?.contributors as unknown[] | undefined)?.push({
      sourceId: "mutated",
      name: "Mutated",
    });
    expect(first.alerts[1]?.contributors).toHaveLength(1);

    version = 2;
    const second = await hazards.alerts([0, 0, 1, 1]);
    expect(second.alerts.map((a) => a.contributors?.map((c) => c.name))).toEqual([
      ["Known A v2"],
      ["Known A v2"],
      ["Known A v2", "Known B v2"],
      [],
      [],
    ]);
  });

  test("preserves exact parity for shared and distinct multi-receipt arrays and isolates mutations", async () => {
    const r1 = { sourceId: "s1", name: "Source 1" };
    const r2 = { sourceId: "s2", name: "Source 2" };
    const sharedTwo = [r1, r2];
    const hazards = orchestratorOver([
      provider({
        getFirePixels: async () => ({
          pixels: [
            {
              id: "p1",
              point: [0, 0],
              observedAt: "2026-10-09T09:00:00Z",
              frpMW: 10,
              instrument: "viirs",
              sources: ["s1"],
              contributors: [r1],
            },
            {
              id: "p2",
              point: [0.1, 0.1],
              observedAt: "2026-10-09T09:00:00Z",
              frpMW: 10,
              instrument: "viirs",
              sources: ["s1"],
              contributors: [r1],
            },
            {
              id: "p3",
              point: [0.2, 0.2],
              observedAt: "2026-10-09T09:00:00Z",
              frpMW: 10,
              instrument: "viirs",
              sources: ["s1", "s2"],
              contributors: sharedTwo,
            },
            {
              id: "p4",
              point: [0.3, 0.3],
              observedAt: "2026-10-09T09:00:00Z",
              frpMW: 10,
              instrument: "viirs",
              sources: ["s1", "s2"],
              contributors: [r1, r2],
            },
            {
              id: "p5",
              point: [0.4, 0.4],
              observedAt: "2026-10-09T09:00:00Z",
              frpMW: 10,
              instrument: "viirs",
              sources: ["s1"],
              contributors: [],
            },
          ],
        }),
      }),
    ]);

    const res = await hazards.firePixels([0, 0, 1, 1], {
      since: "2026-10-08T00:00:00Z",
      instrument: "viirs",
      limit: 100,
    });
    expect(res.pixels.map((p) => p.contributors)).toEqual([[r1], [r1], [r1, r2], [r1, r2], []]);
    expect(res.pixels[2]?.contributors).not.toBe(res.pixels[3]?.contributors);
    r1.name = "Changed Later";
    sharedTwo.push({ sourceId: "s3", name: "Injected" });
    expect(res.pixels[0]?.contributors?.[0]?.name).toBe("Source 1");
    expect(res.pixels[2]?.contributors).toHaveLength(2);
  });

  test("handles 150,000 density cells without leaking internal policy keys", async () => {
    const receipt = { sourceId: "nasa-firms-viirs-fires", name: "NASA FIRMS" };
    const sharedContributors = [receipt];
    const sharedSources = ["nasa-firms-viirs-fires"];
    const sharedNative = ["nasa-firms-viirs-n20"];
    const count = 150_000;
    const cells = new Array(count);
    for (let i = 0; i < count; i++) {
      cells[i] = {
        point: [-120 + (i % 500) * 0.01, 35 + Math.floor(i / 500) * 0.01] as [number, number],
        count: 2,
        frpSumMW: 10,
        frpMaxMW: 6,
        sources: sharedSources,
        nativeSources: sharedNative,
        contributors: sharedContributors,
      };
    }
    const hazards = orchestratorOver([
      provider({
        getFireDensity: async () => ({ cells, sources: sharedNative }),
      }),
    ]);
    const res = await hazards.fireDensity([-125, 30, -110, 45], {
      since: "2026-10-08T00:00:00Z",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(res.cells).toHaveLength(count);
    expect(res.sources).toEqual(["nasa-firms-viirs-n20"]);
    const first = res.cells[0] as unknown as Record<string, unknown>;
    expect("policySources" in first).toBe(false);
    expect("collectionSources" in first).toBe(false);
    expect(res.cells[0]?.contributors).toEqual([receipt]);
    expect(res.cells[0]?.contributors).not.toBe(res.cells[1]?.contributors);
  });
});

test.each(["canonical", "native", "collection"])(
  "retains blocked %s sources while a second density provider is pending",
  async (kind) => {
    const blocked = ["blocked"];
    const captured = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Awaited<ReturnType<HazardsProvider["getFireDensity"]>>>();
    const first = provider({
      id: "first",
      getFireDensity: async () => ({
        sources: kind === "collection" ? blocked : ["allowed"],
        cells: [
          {
            point: [0, 0],
            get count() {
              // The host reads this field while copying the cell.
              captured.resolve();
              return 1;
            },
            frpSumMW: 1,
            frpMaxMW: 1,
            sources: kind === "canonical" ? blocked : [],
            nativeSources: kind === "native" ? blocked : undefined,
            contributors: [{ sourceId: "blocked", name: "Blocked receipt" }],
          },
        ],
      }),
    });
    const second = provider({ id: "second", getFireDensity: () => pending.promise });
    const read = orchestratorOver([first, second], ["blocked"]).fireDensity([0, 0, 1, 1], {
      since: "2026-10-09",
      instrument: "viirs",
      cellDeg: 1,
    });
    await captured.promise;
    blocked.length = 0;
    pending.resolve({ cells: [], sources: [] });
    expect(await read).toEqual({ cells: [], sources: [] });
  },
);

test.each(["nativeSources", "sources"])(
  "filters each cell when getters reuse a mutable %s array",
  async (field) => {
    const shared: string[] = [];
    const cells = ["allowed", "blocked"].map((id, index) => ({
      point: [0, 0] as [number, number],
      count: index + 1,
      frpSumMW: 1,
      frpMaxMW: 1,
      get [field]() {
        shared[0] = id;
        return shared;
      },
    }));
    const host = orchestratorOver(
      [provider({ getFireDensity: async () => ({ cells, sources: ["allowed"] }) })],
      ["blocked"],
    );

    const result = await host.fireDensity([0, 0, 1, 1], {
      since: "2026-10-09",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(result.cells).toMatchObject([{ count: 1, [field]: ["allowed"] }]);
  },
);

test("checks inherited native sources once and returns the captured density sources", async () => {
  let reads = 0;
  class Cell {
    point: [number, number] = [0, 0];
    count = 1;
    frpSumMW = 1;
    frpMaxMW = 1;
    sources = ["allowed"];
    get nativeSources() {
      return [++reads === 1 ? "blocked" : "native"];
    }
  }
  const allowed = new Cell();
  Object.defineProperty(allowed, "sources", { enumerable: false });
  const host = orchestratorOver(
    [
      provider({
        getFireDensity: async () => ({ cells: [new Cell(), allowed], sources: ["allowed"] }),
      }),
    ],
    ["blocked"],
  );

  const result = await host.fireDensity([0, 0, 1, 1], {
    since: "2026-10-09",
    instrument: "viirs",
    cellDeg: 1,
  });
  expect(result).toMatchObject({
    cells: [{ sources: ["allowed"], nativeSources: ["native"] }],
    sources: ["native"],
  });
  expect(reads).toBe(2);
});

test("drops provider-supplied policy fields and detaches shared native IDs", async () => {
  const nativeSources = ["native"];
  const cell = {
    point: [0, 0] as [number, number],
    count: 1,
    frpSumMW: 1,
    frpMaxMW: 1,
    nativeSources,
    policySources: ["injected"],
    collectionSources: ["injected"],
  };
  const host = orchestratorOver([
    provider({
      getFireDensity: async () => ({ cells: [cell, cell], sources: nativeSources }),
    }),
  ]);
  const result = await host.fireDensity([0, 0, 1, 1], {
    since: "2026-10-09",
    instrument: "viirs",
    cellDeg: 1,
  });
  expect(result.cells).toHaveLength(2);
  expect(result.cells[0]).not.toHaveProperty("policySources");
  expect(result.cells[0]).not.toHaveProperty("collectionSources");
  nativeSources.length = 0;
  expect(result.cells[0]?.nativeSources).toEqual(["native"]);
  expect(result.cells[0]?.nativeSources).toBe(result.cells[1]?.nativeSources);
  expect(Object.isFrozen(result.cells[0]?.nativeSources)).toBe(true);
});

test("detaches alert sources when capturing their receipts", async () => {
  const sources = ["wind"];
  const host = orchestratorOver([
    provider({ getAlerts: async () => ({ alerts: [alert("a", sources)] }) }),
  ]);
  const result = await host.alerts([0, 0, 1, 1]);
  sources.length = 0;
  expect(result.alerts[0]?.sources).toEqual(["wind"]);
});

test.each([false, true])(
  "captures density IDs before getters reuse the buffer (receipt also mutates it: %s)",
  async (mutateOnReceipt) => {
    const shared: string[] = [];
    let canonicalReads = 0;
    let nativeReads = 0;
    const cells = ["allowed", "blocked"].map((id, i) => ({
      point: [0, 0] as [number, number],
      count: i + 1,
      frpSumMW: 1,
      frpMaxMW: 1,
      get sources() {
        canonicalReads++;
        shared[0] = id;
        return shared;
      },
      get nativeSources() {
        nativeReads++;
        shared[0] = "allowed";
        return shared;
      },
      get contributors() {
        if (mutateOnReceipt) shared[0] = "later";
        return [{ sourceId: id, name: id }];
      },
    }));
    const host = orchestratorOver(
      [provider({ getFireDensity: async () => ({ cells, sources: ["allowed"] }) })],
      ["blocked"],
    );
    const result = await host.fireDensity([0, 0, 1, 1], {
      since: "2026-10-09",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(result).toMatchObject({
      cells: [
        {
          count: 1,
          sources: ["allowed"],
          nativeSources: ["allowed"],
          contributors: [{ sourceId: "allowed", name: "allowed" }],
        },
      ],
      sources: ["allowed"],
    });
    expect(canonicalReads).toBe(2);
    expect(nativeReads).toBe(2);
  },
);

test("copies enumerable density extras without reading policy fields or invoking setters", async () => {
  const marker = Symbol("provider");
  const cell = {
    point: [0, 0] as [number, number],
    count: 1,
    frpSumMW: 1,
    frpMaxMW: 1,
    lineageComplete: false,
    [marker]: "kept",
    ["__proto__"]: { injected: true },
    get policySources(): never {
      throw new Error("provider cannot supply policy fields");
    },
  };
  Object.defineProperty(cell, "hidden", { value: "private" });
  const host = orchestratorOver([
    provider({ getFireDensity: async () => ({ cells: [cell], sources: ["native"] }) }),
  ]);
  const result = await host.fireDensity([0, 0, 1, 1], {
    since: "2026-10-09",
    instrument: "viirs",
    cellDeg: 1,
  });
  const [copy] = result.cells;
  expect(copy?.lineageComplete).toBe(false);
  expect(Object.getOwnPropertyDescriptor(copy, marker)?.value).toBe("kept");
  expect(Object.getOwnPropertyDescriptor(copy, "__proto__")?.value).toEqual({ injected: true });
  expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
  expect(copy).not.toHaveProperty("hidden");
  expect(copy).not.toHaveProperty("policySources");
});

test.each(["index", "iterator"])(
  "filters a blocked native ID observed once through a shared source array's %s",
  async (kind) => {
    let reads = 0;
    const nextId = () => (++reads === 2 ? "blocked" : "allowed");
    const shared = ["allowed"];
    if (kind === "index") {
      Object.defineProperty(shared, 0, { get: nextId });
    } else {
      shared[Symbol.iterator] = () => [nextId()].values();
    }
    const cell = {
      point: [0, 0] as [number, number],
      count: 1,
      frpSumMW: 1,
      frpMaxMW: 1,
      sources: shared,
      nativeSources: shared,
      contributors: [{ sourceId: "blocked", name: "Blocked receipt" }],
    };
    const host = orchestratorOver(
      [provider({ getFireDensity: async () => ({ cells: [cell], sources: ["allowed"] }) })],
      ["blocked"],
    );
    const result = await host.fireDensity([0, 0, 1, 1], {
      since: "2026-10-09",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(result).toEqual({ cells: [], sources: [] });
    expect(reads).toBe(2);
  },
);
