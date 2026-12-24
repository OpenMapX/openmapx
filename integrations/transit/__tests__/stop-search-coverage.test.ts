import {
  type HostIntegrationContext,
  ProviderRetiredError,
  type TransitProvider,
} from "@openmapx/integration-framework";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { withAttribution } from "@openmapx/mobility-core/result";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import { createTransitOrchestrator } from "../orchestrator.js";

const ATTR: Attribution[] = [{ sourceId: "test", name: "Test" }];

function stop(provider: string): TransitStop {
  return { id: `${provider}:central`, provider, name: "Central", lat: 50, lng: 7, modes: [] };
}

function searching(
  id: string,
  search: TransitProvider["searchStopsByName"],
  sourceId = `${id}-source`,
): { provider: TransitProvider; sourceId: string } {
  return {
    sourceId,
    provider: {
      id,
      prefix: `${id}:`,
      coverage: { all: true },
      priority: 5,
      role: "regional",
      attribution: ATTR,
      capabilities: {
        stops: {
          lookup: false,
          nearby: false,
          bbox: false,
          search: true,
          infrastructure: false,
          platforms: false,
          timetable: false,
        },
        departures: false,
        arrivals: false,
        routes: { lookup: false, forStop: false, stops: false, geometry: false },
        planning: false,
        vehicleJourney: false,
        vehiclePositions: false,
        alerts: { byStop: false, byRoute: false, byBbox: false },
        facilities: false,
      },
      healthCheck: async () => ({ status: "up" }),
      searchStopsByName: search,
    },
  };
}

function answering(id: string) {
  return searching(
    id,
    vi.fn(async () => withAttribution([stop(id)], ATTR, freshnessNow())),
  );
}

function failing(id: string) {
  return searching(
    id,
    vi.fn(async () => {
      throw new Error("upstream down");
    }),
  );
}

function orchestrator(
  entries: { provider: TransitProvider; sourceId: string }[],
  options: { coolingDown?: readonly string[]; disallowedSources?: readonly string[] } = {},
) {
  const recordFailure = vi.fn(async () => {});
  const recordSuccess = vi.fn(async () => {});
  const recordProviderCall = vi.fn();
  const ctx = {
    metricsRecorder: { recordProviderCall },
    providerHealth: {
      isHealthy: async (id: string) => !options.coolingDown?.includes(id),
      recordSuccess,
      recordFailure,
    },
    getDisallowedSourceIds: async () => new Set(options.disallowedSources ?? []),
    getProviderOrder: () => [],
    getIntegrationsByDomain: (domain: string) =>
      domain === "transit"
        ? entries.map(({ provider, sourceId }) => ({
            manifest: { dataSources: [{ sourceId }] },
            providers: new Map([["transit", [provider]]]),
          }))
        : [],
  } as unknown as HostIntegrationContext;
  return {
    transit: createTransitOrchestrator(ctx),
    recordFailure,
    recordSuccess,
    cancelledCalls: () =>
      recordProviderCall.mock.calls.filter(([call]) => call.outcome === "cancelled").length,
  };
}

describe("stop-name search cancellation", () => {
  it("counts an abandoned search in metrics only, even when a provider ignores the signal", async () => {
    const honouring = searching(
      "a",
      vi.fn(
        (_q: string, _l: number, context?: { signal: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            context?.signal.addEventListener("abort", () => reject(context.signal.reason), {
              once: true,
            });
          }),
      ),
    );
    let failIgnoring: (error: Error) => void = () => {};
    const ignoring = searching(
      "b",
      vi.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            failIgnoring = reject;
          }),
      ),
    );
    const { transit, recordFailure, recordSuccess, cancelledCalls } = orchestrator([
      honouring,
      ignoring,
    ]);
    const controller = new AbortController();
    const context = { signal: controller.signal, deadlineAt: Date.now() + 5_000 };

    const search = transit.searchByNameRaw("Central", 30, undefined, context);
    await vi.waitFor(() => expect(ignoring.provider.searchStopsByName).toHaveBeenCalled());
    controller.abort();
    failIgnoring(new Error("upstream down"));

    await expect(search).rejects.toBeDefined();
    await vi.waitFor(() => expect(cancelledCalls()).toBe(2));
    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it("leaves provider health untouched when the host retires a provider mid-call", async () => {
    const retired = searching(
      "a",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: new ProviderRetiredError() });
      }),
    );
    const { transit, recordFailure, cancelledCalls } = orchestrator([retired, answering("b")]);

    const result = await transit.searchByNameRaw("Central", 30);

    expect(result.data.map((stop) => stop.id)).toEqual(["b:central"]);
    expect(recordFailure).not.toHaveBeenCalled();
    expect(cancelledCalls()).toBe(1);
  });

  it("never records a counted failure for repeatedly abandoned searches", async () => {
    const slow = searching(
      "a",
      vi.fn(
        (_q: string, _l: number, context?: { signal: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            context?.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      ),
    );
    const { transit, recordFailure, cancelledCalls } = orchestrator([slow]);
    for (let attempt = 0; attempt < 12; attempt++) {
      const controller = new AbortController();
      const search = transit.searchByNameRaw("Cen", 30, undefined, {
        signal: controller.signal,
        deadlineAt: Date.now() + 5_000,
      });
      await vi.waitFor(() =>
        expect(slow.provider.searchStopsByName).toHaveBeenCalledTimes(attempt + 1),
      );
      controller.abort();
      await expect(search).rejects.toBeDefined();
    }
    await vi.waitFor(() => expect(cancelledCalls()).toBe(12));
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it("keeps the upstream failure when the caller aborts after it settled", async () => {
    const failed = searching(
      "a",
      vi.fn(async () => {
        throw Object.assign(new Error("HTTP 503"), { status: 503 });
      }),
    );
    const { transit, recordFailure } = orchestrator([failed, answering("b")]);
    const controller = new AbortController();

    const result = await transit.searchByNameRaw("Central", 30, undefined, {
      signal: controller.signal,
      deadlineAt: Date.now() + 5_000,
    });
    controller.abort();

    expect(result.data.map((s) => s.id)).toEqual(["b:central"]);
    expect(recordFailure).toHaveBeenCalledWith("a", expect.any(Number), "upstream_5xx", "HTTP 503");
  });
});

describe("stop-name search coverage", () => {
  it("keeps answers from working providers and marks the result partial when one fails", async () => {
    const { transit, recordFailure } = orchestrator([answering("a"), failing("b")]);

    const result = await transit.searchByNameRaw("Central", 30);

    expect(result.data.map((s) => s.id)).toEqual(["a:central"]);
    expect(result.freshness.isPartial).toBe(true);
    expect(recordFailure).toHaveBeenCalledWith(
      "b",
      expect.any(Number),
      "connection",
      "upstream down",
    );
  });

  it("counts a provider in health cooldown as a gap without calling it", async () => {
    const cooling = answering("b");
    const { transit } = orchestrator([answering("a"), cooling], { coolingDown: ["b"] });

    const result = await transit.searchByNameRaw("Central", 30);

    expect(result.data.map((s) => s.id)).toEqual(["a:central"]);
    expect(result.freshness.isPartial).toBe(true);
    expect(cooling.provider.searchStopsByName).not.toHaveBeenCalled();
  });

  it.each([
    ["every provider fails", [failing("a"), failing("b")], {}],
    ["the only provider is in cooldown", [answering("a")], { coolingDown: ["a"] }],
  ])("rejects when %s instead of answering with no stops", async (_case, entries, options) => {
    const { transit } = orchestrator(entries, options);

    await expect(transit.searchByNameRaw("Central", 30)).rejects.toThrow(
      "Transit stop sources unavailable",
    );
    await expect(transit.searchByName("Central", 5)).rejects.toThrow(
      "Transit stop sources unavailable",
    );
  });

  it("treats a provider excluded by the data-use policy as intended, not as a gap", async () => {
    const excluded = failing("b");
    const { transit } = orchestrator([answering("a"), excluded], {
      disallowedSources: [excluded.sourceId],
    });

    const result = await transit.searchByNameRaw("Central", 30);

    expect(result.data.map((s) => s.id)).toEqual(["a:central"]);
    expect(result.freshness.isPartial).toBeUndefined();
    expect(excluded.provider.searchStopsByName).not.toHaveBeenCalled();
  });

  it("answers a complete empty result when providers find nothing or none is eligible", async () => {
    const empty = searching(
      "a",
      vi.fn(async () => withAttribution([], ATTR, freshnessNow())),
    );
    for (const entries of [[empty], []]) {
      const result = await orchestrator(entries).transit.searchByNameRaw("Nowhere", 30);
      expect(result.data).toEqual([]);
      expect(result.freshness.isPartial).toBeUndefined();
    }
  });

  describe("for a place", () => {
    const koeln = { lat: 50.94, lng: 6.97 };
    const homed = (entry: ReturnType<typeof failing>, home: [number, number, number, number]) => {
      Object.assign(entry.provider, { coverage: { bbox: [-10, 35, 30, 60], home } });
      return entry;
    };

    it("isn't partial when a provider fails away from its home area", async () => {
      // ÖBB covers Europe's long-distance trains but is the source for Austria.
      const oebb = homed(failing("oebb"), [9.5, 46.3, 17.3, 49.1]);
      const { transit } = orchestrator([answering("a"), oebb]);

      const result = await transit.searchByNameRaw("Central", 30, undefined, undefined, koeln);

      expect(result.data.map((s) => s.id)).toEqual(["a:central"]);
      expect(result.freshness.isPartial).toBeUndefined();
    });

    it("is partial when a provider fails in its home area", async () => {
      const kvb = homed(failing("kvb"), [6.8, 50.8, 7.2, 51.1]);
      const { transit } = orchestrator([answering("a"), kvb]);

      const result = await transit.searchByNameRaw("Central", 30, undefined, undefined, koeln);

      expect(result.freshness.isPartial).toBe(true);
    });

    it("is partial when a provider without a home area fails or cools down", async () => {
      for (const [entries, options] of [
        [[answering("a"), failing("b")], {}],
        [[answering("a"), answering("b")], { coolingDown: ["b"] }],
      ] as const) {
        const { transit } = orchestrator([...entries], options);
        const result = await transit.searchByNameRaw("Central", 30, undefined, undefined, koeln);
        expect(result.freshness.isPartial).toBe(true);
      }
    });

    it("still rejects when no provider answers", async () => {
      const oebb = homed(failing("oebb"), [9.5, 46.3, 17.3, 49.1]);
      const { transit } = orchestrator([oebb]);

      await expect(
        transit.searchByNameRaw("Central", 30, undefined, undefined, koeln),
      ).rejects.toThrow("Transit stop sources unavailable");
    });
  });

  describe("around a place", () => {
    const place = { lat: 50, lng: 7 };
    /** A provider that looks stops up around a point, with or without boards. */
    const locating = (id: string, boards = true, extra: Partial<TransitProvider> = {}) => {
      const entry = searching(id, undefined);
      const getStopsNearby = vi.fn(async () => withAttribution([stop(id)], ATTR, freshnessNow()));
      const getDepartures = async () => withAttribution([], ATTR, freshnessNow());
      Object.assign(entry.provider, { getStopsNearby }, boards ? { getDepartures } : {}, extra);
      return { ...entry, getStopsNearby };
    };

    it("asks the providers there that have boards", async () => {
      const [near, mapOnly, elsewhere] = [
        locating("near"),
        locating("map", false),
        locating("far", true, { coverage: { bbox: [-10, 35, 0, 45] } }),
      ];
      const { transit } = orchestrator([near, mapOnly, elsewhere, answering("search")]);

      const result = await transit.getStopsNearbyRaw(place, 500);

      expect(result.data.map((s) => s.id)).toEqual(["near:central"]);
      expect(near.getStopsNearby).toHaveBeenCalledWith(50, 7, 500);
      expect(mapOnly.getStopsNearby).not.toHaveBeenCalled();
      expect(elsewhere.getStopsNearby).not.toHaveBeenCalled();
    });

    it("is partial when one of them fails and rejects when all do", async () => {
      const down = locating("down", true, {
        getStopsNearby: async () => {
          throw new Error("upstream down");
        },
      });

      const some = orchestrator([locating("near"), down]);
      const result = await some.transit.getStopsNearbyRaw(place, 500);
      expect(result.data.map((s) => s.id)).toEqual(["near:central"]);
      expect(result.freshness.isPartial).toBe(true);
      expect(some.recordFailure).toHaveBeenCalled();

      await expect(orchestrator([down]).transit.getStopsNearbyRaw(place, 500)).rejects.toThrow(
        "Transit stop sources unavailable",
      );
    });
  });

  it("passes partial coverage through the deduplicated search", async () => {
    const { transit } = orchestrator([answering("a"), failing("b")]);

    const result = await transit.searchByName("Central", 5);

    expect(result.data).toHaveLength(1);
    expect(result.freshness.isPartial).toBe(true);
  });

  it("reports caller cancellation as cancellation, not as a provider outage", async () => {
    const controller = new AbortController();
    const slow = searching(
      "a",
      vi.fn(async () => {
        controller.abort(new Error("caller left"));
        throw new Error("aborted upstream");
      }),
    );
    const { transit } = orchestrator([slow]);

    await expect(
      transit.searchByNameRaw("Central", 30, undefined, {
        signal: controller.signal,
        deadlineAt: Date.now() + 1_000,
      }),
    ).rejects.toThrow("caller left");
  });
});
