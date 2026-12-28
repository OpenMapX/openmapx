import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { describe, expect, it, vi } from "vitest";
import { type Pt, ringArea } from "../web/derive/geometry";
import type { PaintPolygon } from "../web/derive/roads";
import {
  createWorkerCore,
  encodePaintTile,
  type WorkerRequest,
  type WorkerResponse,
} from "../web/worker-core";
import { ALEXANDERPLATZ, fixtureBytes, fixtureTile } from "./fixtures";

const TEMPLATE = "https://maps.example/tiles/data/street_detail/{z}/{x}/{y}.pbf";
const BASEMAP = "https://tiles.example/{z}/{x}/{y}.pbf";
const { x: X, y: Y } = fixtureTile(ALEXANDERPLATZ);
const STREET_URL = `https://maps.example/tiles/data/street_detail/16/${X}/${Y}.pbf`;

function fakeFetch(extra: Record<string, () => Promise<Response>> = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (extra[url]) return extra[url]();
    if (url === STREET_URL) return new Response(fixtureBytes(ALEXANDERPLATZ));
    return new Response(null, { status: 404 });
  });
}

function decodePaint(bytes: ArrayBuffer | null) {
  expect(bytes).not.toBeNull();
  const tile = new VectorTile(new PbfReader(new Uint8Array(bytes as ArrayBuffer)));
  expect(Object.keys(tile.layers)).toEqual(["paint"]);
  const layer = tile.layers.paint;
  if (!layer) throw new Error("no paint layer");
  return Array.from({ length: layer.length }, (_, i) => layer.feature(i)).map((feature) => ({
    props: feature.properties,
    rings: feature.loadGeometry(),
    extent: layer.extent,
  }));
}

/** A core whose answers to non-cancel requests are never null. */
function coreWith(fetchImpl: typeof fetch) {
  const core = createWorkerCore(fetchImpl);
  return {
    cancel: (target: number) => core.handle({ id: 0, kind: "cancel", target }),
    async handle(request: Exclude<WorkerRequest, { kind: "cancel" }>) {
      const result = await core.handle(request);
      if (!result) throw new Error("no answer");
      return result;
    },
  };
}

const paintBytes = (response: WorkerResponse) =>
  "kind" in response && response.kind === "paint" ? response.bytes : undefined;

describe("worker core paint", () => {
  it("encodes a z16 tile as one paint layer with kind and layer", async () => {
    const core = coreWith(fakeFetch());
    const { response, transfer } = await core.handle({
      id: 1,
      kind: "paint",
      z: 16,
      x: X,
      y: Y,
      streetTemplate: TEMPLATE,
    });
    const features = decodePaint(paintBytes(response) ?? null);
    // One feature per kind and layer.
    expect(features.length).toBeGreaterThan(3);
    const kinds = new Set(features.map((f) => f.props.kind));
    for (const kind of ["surface", "rail", "marking"]) expect(kinds).toContain(kind);
    expect(features.every((f) => typeof f.props.layer === "number")).toBe(true);
    expect(features[0]?.extent).toBe(8192);
    expect(transfer).toHaveLength(1);
  });

  it("derives the z16 parent once for its children and keeps each child's geometry in its square", async () => {
    const fetchImpl = fakeFetch();
    const core = coreWith(fetchImpl);
    for (const [z, dx, dy] of [
      [17, 0, 0],
      [17, 1, 1],
      [18, 3, 2],
    ] as const) {
      const f = 2 ** (z - 16);
      const { response } = await core.handle({
        id: 2,
        kind: "paint",
        z,
        x: X * f + dx,
        y: Y * f + dy,
        streetTemplate: TEMPLATE,
      });
      const features = decodePaint(paintBytes(response) ?? null);
      expect(features.length).toBeGreaterThan(0);
      for (const feature of features)
        for (const ring of feature.rings)
          for (const p of ring) {
            expect(p.x).toBeGreaterThanOrEqual(-64);
            expect(p.x).toBeLessThanOrEqual(8192 + 64);
            expect(p.y).toBeGreaterThanOrEqual(-64);
            expect(p.y).toBeLessThanOrEqual(8192 + 64);
          }
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("answers null for a missing street tile", async () => {
    const core = coreWith(fakeFetch());
    const { response } = await core.handle({
      id: 3,
      kind: "paint",
      z: 16,
      x: 1,
      y: 1,
      streetTemplate: TEMPLATE,
    });
    expect(response).toEqual({ id: 3, kind: "paint", bytes: null });
  });

  it("clips all 16 z18 subtiles within margin bounds without dropping geometry", async () => {
    const core = coreWith(fakeFetch());
    let nonEmptySubtiles = 0;
    for (let dx = 0; dx < 4; dx++) {
      for (let dy = 0; dy < 4; dy++) {
        const { response } = await core.handle({
          id: 100 + dx * 4 + dy,
          kind: "paint",
          z: 18,
          x: X * 4 + dx,
          y: Y * 4 + dy,
          streetTemplate: TEMPLATE,
        });
        const raw = paintBytes(response) ?? null;
        expect(raw).not.toBeNull();
        const tile = new VectorTile(new PbfReader(new Uint8Array(raw as ArrayBuffer)));
        const layer = tile.layers.paint;
        if (!layer) continue;
        nonEmptySubtiles++;
        for (let i = 0; i < layer.length; i++) {
          for (const ring of layer.feature(i).loadGeometry()) {
            expect(ring.length).toBeGreaterThanOrEqual(4);
            for (const p of ring) {
              expect(p.x).toBeGreaterThanOrEqual(-64);
              expect(p.x).toBeLessThanOrEqual(8192 + 64);
              expect(p.y).toBeGreaterThanOrEqual(-64);
              expect(p.y).toBeLessThanOrEqual(8192 + 64);
            }
          }
        }
      }
    }
    expect(nonEmptySubtiles).toBeGreaterThan(8);
  });
});

function pendingTiles() {
  const calls: { url: string; signal?: AbortSignal | null; resolve(response: Response): void }[] =
    [];
  const core = coreWith(
    (input, init) =>
      new Promise<Response>((resolve) => {
        // Deliberately allow an aborted transport to deliver its reply late.
        calls.push({ url: String(input), signal: init?.signal, resolve });
      }),
  );
  return { core, calls };
}

const paint = { id: 1, kind: "paint", z: 16, x: X, y: Y, streetTemplate: TEMPLATE } as const;
const objects = {
  id: 2,
  kind: "objects" as const,
  cellX: X,
  cellY: Y,
  streetTemplate: TEMPLATE,
  basemapTemplates: [],
  basemapMaxzoom: 14,
};

describe("worker tile acquisition", () => {
  it.each([404, 503])(
    "closes unused %i response bodies before releasing download slots",
    async (status) => {
      let open = 0;
      let peak = 0;
      const core = coreWith(async () => {
        peak = Math.max(peak, ++open);
        return new Response(
          new ReadableStream({
            async cancel() {
              await new Promise((resolve) => setTimeout(resolve, 0));
              open--;
            },
          }),
          { status },
        );
      });
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, id) => core.handle({ ...paint, id, x: X + id })),
      );
      expect(peak).toBeLessThanOrEqual(6);
      expect(open).toBe(0);
      for (const result of results)
        expect(result.response).toMatchObject(
          status === 404
            ? { kind: "paint", bytes: null }
            : { error: expect.stringContaining("503") },
        );
    },
  );

  it("bounds active downloads and drops cancelled queued cells before they start", async () => {
    const { core, calls } = pendingTiles();
    const cells = Array.from({ length: 49 }, (_, id) =>
      core.handle({ ...objects, id, cellX: X + id }),
    );
    const started = calls.length;
    expect(started).toBeGreaterThan(0);
    expect(started).toBeLessThanOrEqual(6);
    for (let id = 48; id >= 0; id--) await core.cancel(id);
    expect(calls.every(({ signal }) => signal?.aborted)).toBe(true);
    for (const call of calls) call.resolve(new Response(null, { status: 404 }));
    const results = await Promise.all(cells);
    expect(
      results.every(({ response }) => "error" in response && response.error === "cancelled"),
    ).toBe(true);
    expect(calls).toHaveLength(started);
  });

  it("keeps a shared URL alive across paint, objects and sibling paint requests until the last consumer leaves", async () => {
    const { core, calls } = pendingTiles();
    const parent = core.handle(paint);
    const child = core.handle({ ...paint, id: 3, z: 17, x: 2 * X + 1, y: 2 * Y });
    const cell = core.handle(objects);
    expect(calls).toHaveLength(1);
    await core.cancel(1);
    await core.cancel(3);
    expect(calls[0]?.signal?.aborted).toBe(false);
    calls[0]?.resolve(new Response(fixtureBytes(ALEXANDERPLATZ)));
    expect((await cell).response).toMatchObject({
      kind: "objects",
      instances: expect.arrayContaining([expect.objectContaining({ count: expect.any(Number) })]),
    });
    for (const result of await Promise.all([parent, child]))
      expect(result.response).toMatchObject({ error: "cancelled" });
    expect(calls).toHaveLength(1);
  });

  it("rejects orphaned work before reading its body and ignores a late reply during a retry", async () => {
    const { core, calls } = pendingTiles();
    const stale = core.handle(paint);
    await core.cancel(1);
    expect(calls[0]?.signal?.aborted).toBe(true);
    const retry = core.handle({ ...paint, id: 2 });
    const late = new Response(fixtureBytes(ALEXANDERPLATZ));
    const read = vi.spyOn(late, "arrayBuffer");
    calls[0]?.resolve(late);
    expect((await stale).response).toEqual({ id: 1, error: "cancelled" });
    expect(read).not.toHaveBeenCalled();
    const shared = core.handle({ ...paint, id: 3 });
    expect(calls).toHaveLength(2);
    calls[1]?.resolve(new Response(null, { status: 404 }));
    for (const result of await Promise.all([retry, shared]))
      expect(result.response).toMatchObject({ kind: "paint", bytes: null });
  });

  it("releases both sources of a cancelled cell but keeps a shared forest parent", async () => {
    const { core, calls } = pendingTiles();
    const first = core.handle({ ...objects, basemapTemplates: [BASEMAP] });
    const next = core.handle({ ...objects, id: 3, cellX: X ^ 1, basemapTemplates: [BASEMAP] });
    expect(calls).toHaveLength(3);
    await core.cancel(2);
    expect(calls.filter(({ signal }) => signal?.aborted).map(({ url }) => url)).toEqual([
      STREET_URL,
    ]);
    await core.cancel(3);
    expect(calls.every(({ signal }) => signal?.aborted)).toBe(true);
    for (const call of calls) call.resolve(new Response(null, { status: 404 }));
    for (const result of await Promise.all([first, next]))
      expect(result.response).toMatchObject({ error: "cancelled" });
  });

  it("retries a failed download without poisoning completed tile caches", async () => {
    const { core, calls } = pendingTiles();
    const failed = core.handle(paint);
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
    calls[0]?.resolve(new Response(null, { status: 503 }));
    expect((await failed).response).toMatchObject({ error: expect.stringContaining("503") });
    const retry = core.handle({ ...paint, id: 2 });
    expect(calls).toHaveLength(2);
    calls[1]?.resolve(new Response(fixtureBytes(ALEXANDERPLATZ)));
    expect(decodePaint(paintBytes((await retry).response) ?? null).length).toBeGreaterThan(0);
  });
});

describe("worker core objects", () => {
  it.each([
    { source: "street", streetTemplate: TEMPLATE, basemapTemplates: [] },
    { source: "forest", streetTemplate: null, basemapTemplates: [BASEMAP] },
    { source: "street and forest", streetTemplate: TEMPLATE, basemapTemplates: [BASEMAP] },
  ])(
    "returns an error when all configured sources fail ($source)",
    async ({ streetTemplate, basemapTemplates }) => {
      const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
      const core = coreWith(fetchImpl);
      const request = { ...objects, streetTemplate, basemapTemplates };
      expect((await core.handle(request)).response).toMatchObject({
        error: expect.stringContaining("503"),
      });
      fetchImpl.mockImplementation(async () => new Response(null, { status: 404 }));
      expect((await core.handle(request)).response).toEqual({
        id: objects.id,
        kind: "objects",
        instances: [],
      });
      const calls = fetchImpl.mock.calls.length;
      await core.handle(request);
      expect(fetchImpl).toHaveBeenCalledTimes(calls);
    },
  );

  it("retries the unavailable street source even when the forest tile was empty", async () => {
    const street = vi.fn(async () => new Response(fixtureBytes(ALEXANDERPLATZ)));
    street.mockRejectedValueOnce(new Error("disconnected"));
    const fetchImpl = fakeFetch({ [STREET_URL]: street });
    const core = coreWith(fetchImpl);
    const request = { ...objects, basemapTemplates: [BASEMAP] };
    expect((await core.handle(request)).response).toMatchObject({
      kind: "objects",
      instances: [],
      partial: true,
    });
    const { response } = await core.handle(request);
    expect(response).toMatchObject({
      kind: "objects",
      instances: expect.arrayContaining([expect.objectContaining({ kind: "signal" })]),
    });
    expect(response).not.toHaveProperty("partial");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe(STREET_URL);
  });

  it("serves paint and objects for one tile from a single street fetch", async () => {
    const fetchImpl = fakeFetch();
    const core = coreWith(fetchImpl);
    const paint = await core.handle({
      id: 6,
      kind: "paint",
      z: 16,
      x: X,
      y: Y,
      streetTemplate: TEMPLATE,
    });
    const request = {
      id: 7,
      kind: "objects" as const,
      cellX: X,
      cellY: Y,
      streetTemplate: TEMPLATE,
      basemapTemplates: [BASEMAP],
      basemapMaxzoom: 14,
    };
    const objects = await core.handle(request);
    const again = await core.handle({ ...request, id: 8 });
    const instances = (r: WorkerResponse) =>
      "kind" in r && r.kind === "objects" ? r.instances : [];
    expect(decodePaint(paintBytes(paint.response) ?? null).length).toBeGreaterThan(0);
    expect(instances(objects.response).reduce((s, set) => s + set.count, 0)).toBeGreaterThan(10);
    const signal = instances(objects.response).find((set) => set.kind === "signal");
    expect(signal?.signalNodes).toHaveLength(2 * (signal?.count ?? 0));
    // A cached cell is served again intact: transfers never detach the cache.
    expect(instances(again.response)).toEqual(instances(objects.response));
    const streetCalls = fetchImpl.mock.calls.filter(([url]) => String(url) === STREET_URL);
    expect(streetCalls).toHaveLength(1);
  });
});

describe("worker core objects with a failing basemap", () => {
  it("still places street objects when the basemap tile fails", async () => {
    const fetchImpl = fakeFetch({
      [`https://tiles.example/14/${Math.floor(X / 4)}/${Math.floor(Y / 4)}.pbf`]: async () =>
        new Response(null, { status: 500 }),
    });
    const core = coreWith(fetchImpl);
    const { response } = await core.handle({
      id: 9,
      kind: "objects",
      cellX: X,
      cellY: Y,
      streetTemplate: TEMPLATE,
      basemapTemplates: [BASEMAP],
      basemapMaxzoom: 14,
    });
    expect(response).toMatchObject({ kind: "objects", partial: true });
    const instances = "kind" in response && response.kind === "objects" ? response.instances : [];
    expect(instances.reduce((sum, set) => sum + set.count, 0)).toBeGreaterThan(10);
  });
});

describe("worker core lane highlight", () => {
  const centre = (): [number, number] => {
    const n = 2 ** 16;
    const lng = ((X + 0.5) / n) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (Y + 0.5)) / n))) * 180) / Math.PI;
    return [lng, lat];
  };
  const request = (wayId: number): Extract<WorkerRequest, { kind: "lane-highlight" }> => ({
    id: 7,
    kind: "lane-highlight",
    streetTemplate: TEMPLATE,
    wayId,
    approach: [[centre()[0] - 0.001, centre()[1]], centre()],
    engineLanes: [{ indications: ["through"], valid: true }],
    recommended: [0],
    classes: ["urban", "motorway"],
  });

  it("promotes a queued street URL when lane guidance needs it and still serves the cell", async () => {
    const { core, calls } = pendingTiles();
    const backlog = Array.from({ length: 12 }, (_, i) =>
      core.handle({ ...paint, id: i + 100, x: X + i + 1 }),
    );
    const cell = core.handle(objects);
    const lanes = core.handle(request(1));
    expect(calls.length).toBeLessThanOrEqual(6);
    expect(calls.at(-1)?.url).toBe(STREET_URL);
    for (let i = 0; i < backlog.length; i++) await core.cancel(i + 100);
    for (const call of calls)
      call.resolve(new Response(call.url === STREET_URL ? fixtureBytes(ALEXANDERPLATZ) : null));
    expect((await lanes).response).toMatchObject({
      kind: "lane-highlight",
      answer: { reason: "no-way" },
    });
    expect((await cell).response).toMatchObject({ kind: "objects" });
    expect(calls.filter(({ url }) => url === STREET_URL)).toHaveLength(1);
    await Promise.all(backlog);
  });

  it("reads the street tiles the approach passes and answers with a reason when the way is absent", async () => {
    const fetchMock = fakeFetch();
    const core = coreWith(fetchMock);
    const { response } = await core.handle(request(1));
    expect(response).toEqual({
      id: 7,
      kind: "lane-highlight",
      answer: { polygons: null, reason: "no-way" },
    });
    expect(fetchMock).toHaveBeenCalledWith(STREET_URL, { signal: expect.any(AbortSignal) });
  });

  it("also reads a tile a sparse approach crosses between two vertices", async () => {
    const n = 2 ** 16;
    const lngOf = (x: number) => ((x + 0.5) / n) * 360 - 180;
    const fetchMock = fakeFetch();
    const core = coreWith(fetchMock);
    // One vertex in the tile west of (X, Y), one in the tile east of it.
    await core.handle({
      ...request(1),
      approach: [
        [lngOf(X - 1), centre()[1]],
        [lngOf(X + 1), centre()[1]],
      ],
    });
    expect(fetchMock).toHaveBeenCalledWith(STREET_URL, { signal: expect.any(AbortSignal) });
  });

  it("answers no-ids without street tiles", async () => {
    const core = coreWith(
      fakeFetch({ [STREET_URL]: async () => new Response(null, { status: 404 }) }),
    );
    const { response } = await core.handle(request(1));
    expect(response).toMatchObject({ answer: { polygons: null, reason: "no-ids" } });
  });
});

describe("encodePaintTile", () => {
  it("keeps a 0.10 m line within 10 % at z18", () => {
    // z18 at 52.5°N: 0.0227 m per 4096-unit; the encoder writes 8192 units per tile.
    const metresPerUnit = 0.0227 / 2;
    const line: PaintPolygon = {
      kind: "rail",
      layer: 0,
      rings: [
        [
          [10, 10],
          [20, 10],
          [20, 10.1],
          [10, 10.1],
        ],
      ],
    };
    const tile = new VectorTile(
      new PbfReader(encodePaintTile([line], [0, 0], metresPerUnit, 8192)),
    );
    const feature = tile.layers.paint?.feature(0);
    const ring = (feature?.loadGeometry()[0] ?? []).map((p): Pt => [p.x, p.y]);
    const area = Math.abs(ringArea(ring)) * metresPerUnit * metresPerUnit;
    expect(Math.abs(area / 10 - 0.1) / 0.1).toBeLessThan(0.1);
    expect(feature?.properties).toEqual({ kind: "rail", layer: 0 });
  });
});
