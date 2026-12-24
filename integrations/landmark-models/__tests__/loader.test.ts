import { describe, expect, it, vi } from "vitest";
import { LandmarkCatalogue } from "../web/loader";
import type { CellResponse, CoverageResponse, WireAsset } from "../wire";

const API = "https://app.example";
const COVERAGE_URL = `${API}/api/integrations/landmark-models/coverage`;

function coverage(revision: string, occupied = ["2074/1409"]): CoverageResponse {
  return {
    revision,
    complete: true,
    cellZoom: 12,
    occupied,
    providers: [],
    licence: {
      name: "ODbL-1.0",
      url: "https://opendatacommons.org/licenses/odbl/1-0/",
      notice: "n",
    },
  };
}

function asset(id: string, lngLat: [number, number], minZoom = 15): WireAsset {
  const [lng, lat] = lngLat;
  return {
    id,
    name: id,
    anchor: lngLat,
    bounds: [lng - 0.0005, lat - 0.0005, lng + 0.0005, lat + 0.0005],
    elevationM: 0,
    minZoom,
    models: { low: `/api/integrations/landmark-models/models/p/${"a".repeat(64)}.glb` },
    replaces: [],
    grounding: "anchor",
    derivedFootprintAllowed: false,
    receipts: [0],
  };
}

function cell(revision: string, assets: WireAsset[]): CellResponse {
  return { revision, receipts: [{ sourceId: "src", name: "Source" }], assets };
}

function fakeFetch(routes: Map<string, () => unknown>) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    const handler = routes.get(url.replace(/\?.*$/s, ""));
    if (!handler) return new Response("", { status: 404 });
    return new Response(JSON.stringify(handler()), { status: 200 });
  });
}

const PARIS: [number, number, number, number] = [2.28, 48.85, 2.31, 48.87];

describe("LandmarkCatalogue", () => {
  it("stops a detached query after shared coverage resolves, before asking for cells", async () => {
    const fetchImpl = fakeFetch(new Map([[COVERAGE_URL, () => coverage("rev1")]]));
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl as never });
    const controller = new AbortController();
    const pending = catalogue.candidates(PARIS, 16, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retains recent coverage but releases old cells during a long journey", async () => {
    const cells = Array.from({ length: 140 }, (_, i) => `${2074 + i}/1409`);
    const routes = new Map<string, () => unknown>([[COVERAGE_URL, () => coverage("rev", cells)]]);
    for (const id of cells)
      routes.set(`${API}/api/integrations/landmark-models/cells/${id}`, () => cell("rev", []));
    const fetchImpl = fakeFetch(routes);
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl as never });
    const { signal } = new AbortController();
    const visit = async (x: number) => {
      const lng = ((x + 0.5) / 4096) * 360 - 180;
      await catalogue.candidates([lng, 48.86, lng, 48.86], 16, signal);
    };
    for (let i = 0; i < cells.length; i++) await visit(2074 + i);
    fetchImpl.mockClear();
    await visit(2074 + cells.length - 1);
    await visit(2074);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${API}/api/integrations/landmark-models/cells/2074/1409?r=rev`,
    ]);
  });

  it.each(["status", "transport", "body"])(
    "keeps both neighbours around a %s failure and retries only the missing cell",
    async (failure) => {
      const occupied = ["2074/1409", "2075/1409", "2076/1409"];
      const url = (id: string) => `${API}/api/integrations/landmark-models/cells/${id}?r=rev`;
      const middle = url("2075/1409");
      let available = false;
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        if (input === COVERAGE_URL) return Response.json(coverage("rev", occupied));
        if (input === middle && !available) {
          if (failure === "transport") throw new TypeError("disconnected");
          if (failure === "body")
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new TypeError("body failed"));
                },
              }),
            );
          return new Response(null, { status: 503 });
        }
        if (input === url("2074/1409"))
          return Response.json(cell("rev", [asset("A", [2.31, 48.86])]));
        if (input === middle) return Response.json(cell("rev", [asset("B", [2.4, 48.86])]));
        if (input === url("2076/1409"))
          return Response.json(cell("rev", [asset("C", [2.48, 48.86])]));
        throw new Error("unexpected cell");
      });
      const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl });
      const { signal } = new AbortController();
      const read = () => catalogue.candidates([2.3, 48.85, 2.5, 48.87], 16, signal);
      const partial = await read();
      expect(partial.complete).toBe(false);
      expect(partial.candidates.map((c) => c.asset.id).sort()).toEqual(["A", "C"]);
      available = true;
      fetchImpl.mockClear();
      const full = await read();
      expect(full.complete).toBe(true);
      expect(full.candidates.map((c) => c.asset.id).sort()).toEqual(["A", "B", "C"]);
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([middle]);
    },
  );

  it("propagates cancellation during cell retrieval without continuing to the next cell", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (input === COVERAGE_URL) return Response.json(coverage("rev", ["2074/1409", "2075/1409"]));
      controller.abort();
      throw controller.signal.reason;
    });
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl });
    await expect(
      catalogue.candidates([2.3, 48.85, 2.4, 48.87], 16, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("requests only occupied cells and passes r", async () => {
    const routes = new Map<string, () => unknown>([
      [COVERAGE_URL, () => coverage("rev1")],
      [`${API}/api/integrations/landmark-models/cells/2074/1409`, () => cell("rev1", [])],
    ]);
    const fetchImpl = fakeFetch(routes);
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl as never });
    await catalogue.ensureCoverage();
    await catalogue.candidates(PARIS, 16, new AbortController().signal);
    const urls = fetchImpl.mock.calls.map(([url]) => url);
    expect(urls).toEqual([
      COVERAGE_URL,
      `${API}/api/integrations/landmark-models/cells/2074/1409?r=rev1`,
    ]);
  });

  it("keeps the viewed cells, but not the shared coverage, out of the browser's own cache", async () => {
    const fetchImpl = fakeFetch(
      new Map<string, () => unknown>([
        [COVERAGE_URL, () => coverage("rev1")],
        [`${API}/api/integrations/landmark-models/cells/2074/1409`, () => cell("rev1", [])],
      ]),
    );
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl as never });
    await catalogue.candidates(PARIS, 16, new AbortController().signal);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.cache)).toEqual([undefined, "no-store"]);
  });

  it("filters candidates by minZoom and orders by distance", async () => {
    const near = asset("near", [2.295, 48.86]);
    const far = asset("far", [2.305, 48.866]);
    const tall = asset("tall", [2.296, 48.861], 17);
    const routes = new Map<string, () => unknown>([
      [COVERAGE_URL, () => coverage("rev1")],
      [
        `${API}/api/integrations/landmark-models/cells/2074/1409`,
        () => cell("rev1", [far, tall, near]),
      ],
    ]);
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fakeFetch(routes) as never });
    await catalogue.ensureCoverage();
    const { candidates: found } = await catalogue.candidates(
      PARIS,
      16,
      new AbortController().signal,
    );
    expect(found.map((c) => c.asset.id)).toEqual(["near", "far"]);
    expect(found[0]?.receipts).toEqual([{ sourceId: "src", name: "Source" }]);
  });

  it("refetches coverage when a cell revision differs", async () => {
    let revision = "rev1";
    const routes = new Map<string, () => unknown>([
      [COVERAGE_URL, () => coverage(revision)],
      [`${API}/api/integrations/landmark-models/cells/2074/1409`, () => cell("rev2", [])],
    ]);
    const fetchImpl = fakeFetch(routes);
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl as never });
    await catalogue.ensureCoverage();
    revision = "rev2";
    await catalogue.candidates(PARIS, 16, new AbortController().signal);
    const coverageCalls = fetchImpl.mock.calls.filter(([url]) => url === COVERAGE_URL);
    expect(coverageCalls).toHaveLength(2);
    expect(coverageCalls[1]?.[1]).toMatchObject({ cache: "reload" });
    expect((await catalogue.ensureCoverage()).revision).toBe("rev2");
  });

  it("uses a mismatched cell once but does not keep cells from the old revision", async () => {
    let revision = "rev1";
    const occupied = ["2074/1409", "2075/1409"];
    const cellUrl = (cell: string) => `${API}/api/integrations/landmark-models/cells/${cell}`;
    const routes = new Map<string, () => unknown>([
      [COVERAGE_URL, () => coverage(revision, occupied)],
      [cellUrl("2074/1409"), () => cell(revision, [asset("x", [2.31, 48.86])])],
      [cellUrl("2075/1409"), () => cell(revision, [asset("y", [2.38, 48.86])])],
    ]);
    const fetchImpl = fakeFetch(routes);
    const catalogue = new LandmarkCatalogue({ apiUrl: API, fetch: fetchImpl as never });
    const west: [number, number, number, number] = [2.3, 48.85, 2.32, 48.87];
    const both: [number, number, number, number] = [2.3, 48.85, 2.4, 48.87];
    await catalogue.candidates(west, 16, new AbortController().signal);
    // The API moves to a new release; the next new cell reveals it.
    revision = "rev2";
    const { candidates: found } = await catalogue.candidates(
      both,
      16,
      new AbortController().signal,
    );
    expect(found.map((c) => c.asset.id).sort()).toEqual(["x", "y"]);
    fetchImpl.mockClear();
    await catalogue.candidates(both, 16, new AbortController().signal);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${cellUrl("2074/1409")}?r=rev2`]);
  });

  it("refetches coverage older than five minutes on ensureCoverage", async () => {
    let now = 0;
    const routes = new Map<string, () => unknown>([[COVERAGE_URL, () => coverage("rev1")]]);
    const fetchImpl = fakeFetch(routes);
    const catalogue = new LandmarkCatalogue({
      apiUrl: API,
      fetch: fetchImpl as never,
      now: () => now,
    });
    await catalogue.ensureCoverage();
    now = 299_000;
    await catalogue.ensureCoverage();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now = 301_000;
    await catalogue.ensureCoverage();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("drops cached cells when the coverage revision changes", async () => {
    let revision = "rev1";
    const routes = new Map<string, () => unknown>([
      [COVERAGE_URL, () => coverage(revision)],
      [`${API}/api/integrations/landmark-models/cells/2074/1409`, () => cell(revision, [])],
    ]);
    let now = 0;
    const fetchImpl = fakeFetch(routes);
    const catalogue = new LandmarkCatalogue({
      apiUrl: API,
      fetch: fetchImpl as never,
      now: () => now,
    });
    await catalogue.ensureCoverage();
    await catalogue.candidates(PARIS, 16, new AbortController().signal);
    await catalogue.candidates(PARIS, 16, new AbortController().signal);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    revision = "rev2";
    now = 400_000;
    await catalogue.ensureCoverage();
    await catalogue.candidates(PARIS, 16, new AbortController().signal);
    expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe(
      `${API}/api/integrations/landmark-models/cells/2074/1409?r=rev2`,
    );
  });
});
