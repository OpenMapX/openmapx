import { afterEach, describe, expect, it, vi } from "vitest";
import { absoluteTemplate, createMapDetailsWorker } from "../web/worker-client";
import type { WorkerRequest, WorkerResponse } from "../web/worker-core";

const TEMPLATE = "https://maps.example/street/{z}/{x}/{y}.pbf";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("absoluteTemplate", () => {
  it("resolves relative templates without escaping the placeholders", () => {
    expect(
      absoluteTemplate("/tiles/data/street_detail/{z}/{x}/{y}.pbf", "https://maps.example/a/"),
    ).toBe("https://maps.example/tiles/data/street_detail/{z}/{x}/{y}.pbf");
    expect(absoluteTemplate(TEMPLATE, "https://other.example/")).toBe(TEMPLATE);
  });
});

describe("inline fallback", () => {
  it("derives in this thread when workers are unavailable", async () => {
    vi.stubGlobal("Worker", undefined);
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createMapDetailsWorker();
    expect(await client.paint(16, 1, 2, TEMPLATE)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("https://maps.example/street/16/1/2.pbf", {
      signal: expect.any(AbortSignal),
    });
    expect(
      await client.objects({
        cellX: 1,
        cellY: 2,
        streetTemplate: TEMPLATE,
        basemapTemplates: [],
        basemapMaxzoom: 14,
      }),
    ).toEqual([]);
    client.dispose();
  });

  it("distinguishes partial object cells from failed and complete empty cells", async () => {
    vi.stubGlobal("Worker", undefined);
    let connected = false;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL) =>
        new Response(null, {
          status: !connected && String(input).includes("/street/") ? 503 : 404,
        }),
    );
    const client = createMapDetailsWorker();
    const query = {
      cellX: 1,
      cellY: 2,
      streetTemplate: TEMPLATE,
      basemapTemplates: [],
      basemapMaxzoom: 14,
    };
    await expect(client.objects(query)).rejects.toThrow("503");
    const mixed = { ...query, basemapTemplates: ["https://tiles.example/{z}/{x}/{y}.pbf"] };
    expect(await client.objects(mixed)).toHaveProperty("partial", true);
    connected = true;
    expect(await client.objects(mixed)).toEqual([]);
    client.dispose();
  });

  it("answers lane-highlight requests inline and null after disposal", async () => {
    vi.stubGlobal("Worker", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const client = createMapDetailsWorker();
    const query = {
      streetTemplate: TEMPLATE,
      wayId: 1,
      approach: [
        [13.4, 52.5],
        [13.401, 52.5],
      ] as [number, number][],
      engineLanes: [{ indications: ["through"], valid: true }],
      recommended: [0],
      classes: ["urban" as const],
    };
    expect(await client.laneHighlight(query)).toEqual({ polygons: null, reason: "no-ids" });
    client.dispose();
    expect(await client.laneHighlight(query)).toBeNull();
  });

  it("answers null for a request superseded before it finished", async () => {
    vi.stubGlobal("Worker", undefined);
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createMapDetailsWorker();
    const controller = new AbortController();
    const pending = client.paint(16, 1, 2, TEMPLATE, controller.signal);
    controller.abort();
    expect(await pending).toBeNull();
    await client.paint(16, 3, 4, TEMPLATE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("aborts inline downloads on disposal even without a caller signal", async () => {
    vi.stubGlobal("Worker", undefined);
    let resolve: (response: Response) => void = () => {};
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = createMapDetailsWorker();
    const pending = client.paint(16, 1, 2, TEMPLATE);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    client.dispose();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    resolve(new Response(null, { status: 503 }));
    expect(await pending).toBeNull();
  });
});

describe("worker transport", () => {
  class FakeWorker {
    static last: FakeWorker | null = null;
    posted: Array<{ request: WorkerRequest; transfer?: Transferable[] }> = [];
    onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null;
    onerror: (() => void) | null = null;
    terminated = false;
    constructor(
      readonly url: URL,
      readonly options: WorkerOptions,
    ) {
      FakeWorker.last = this;
    }
    postMessage(request: WorkerRequest, transfer?: Transferable[]) {
      this.posted.push({ request, transfer });
    }
    reply(response: WorkerResponse) {
      this.onmessage?.({ data: response } as MessageEvent<WorkerResponse>);
    }
    terminate() {
      this.terminated = true;
    }
  }

  it("posts requests to a module worker and resolves their answers", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const client = createMapDetailsWorker();
    const worker = FakeWorker.last as FakeWorker;
    expect(worker.options).toEqual({ type: "module" });
    expect(String(worker.url)).toContain("map-details-worker");
    const pending = client.paint(17, 3, 4, TEMPLATE);
    const [{ request }] = worker.posted as [{ request: WorkerRequest }];
    expect(request).toMatchObject({ kind: "paint", z: 17, x: 3, y: 4, streetTemplate: TEMPLATE });
    const bytes = new ArrayBuffer(8);
    worker.reply({ id: request.id, kind: "paint", bytes });
    expect(await pending).toBe(bytes);
    client.dispose();
    expect(worker.terminated).toBe(true);
  });

  it("cancels a superseded request in the worker and ignores its late answer", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const client = createMapDetailsWorker();
    const worker = FakeWorker.last as FakeWorker;
    const controller = new AbortController();
    const pending = client.objects(
      {
        cellX: 1,
        cellY: 2,
        streetTemplate: null,
        basemapTemplates: [TEMPLATE],
        basemapMaxzoom: 14,
      },
      controller.signal,
    );
    controller.abort();
    expect(await pending).toBeNull();
    const [first, second] = worker.posted;
    expect(second?.request).toEqual({
      id: expect.any(Number),
      kind: "cancel",
      target: first?.request.id,
    });
    worker.reply({ id: first?.request.id ?? 0, kind: "objects", instances: [] });
  });

  it("answers null after disposal instead of deriving in this thread", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createMapDetailsWorker();
    client.dispose();
    expect(await client.paint(16, 1, 2, TEMPLATE)).toBeNull();
    // Give a stray inline derivation the chance to start before checking it did not.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
