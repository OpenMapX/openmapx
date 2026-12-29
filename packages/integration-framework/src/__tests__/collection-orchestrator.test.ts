import type { BBox } from "@openmapx/core";
import { describe, expect, test, vi } from "vitest";
import { createCollectionOrchestrator, createProviderOutages } from "../collection-orchestrator";
import type { HostIntegrationContext } from "../context";

interface Item {
  id: string;
  sources: string[];
}
interface Query {
  excludedSourceIds?: readonly string[];
  hint?: string;
}
interface Provider {
  id: string;
  coverage?: { bbox: BBox } | { all: true };
  list(bbox: BBox, q: Query): Promise<{ items: Item[]; partial?: "area" | "unavailable" }>;
}

const BBOX: BBox = [8.38, 49.0, 8.42, 49.02];

function provider(id: string, result: Item[] | Error, over: Partial<Provider> = {}): Provider {
  return {
    id,
    list: vi.fn(async () => {
      if (result instanceof Error) throw result;
      return { items: result };
    }),
    ...over,
  };
}

function ctxWith(providers: Provider[], disallowed?: string[], lines: string[] = []) {
  return {
    getIntegrationsByDomain: (domain: string) =>
      domain === "cameras"
        ? providers.map((p) => ({ id: p.id, providers: new Map([["cameras", [p]]]) }))
        : [],
    getProviderOrder: () => [],
    getDisallowedSourceIds: disallowed ? async () => new Set(disallowed) : undefined,
    log: {
      warn: (m: string) => lines.push(`warn ${m}`),
      info: (m: string) => lines.push(`info ${m}`),
      debug: (m: string) => lines.push(`debug ${m}`),
      error: (m: string) => lines.push(`error ${m}`),
    },
  } as unknown as HostIntegrationContext;
}

function collection(ctx: HostIntegrationContext) {
  return createCollectionOrchestrator<Provider, Item, Query>(ctx, {
    domain: "cameras",
    logPrefix: "test",
    name: "list",
    run: (p, bbox, q) => p.list(bbox, q),
    sourcesOf: (item) => item.sources,
  });
}

describe("provider outages", () => {
  test("logs a provider failure with any thrown value without throwing", () => {
    const warn = vi.fn();
    const outages = createProviderOutages(
      { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
      "demo",
    );
    outages.failed("a", "read", Object.create(null));
    outages.failed("b", "read", Symbol("odd"));
    expect(warn.mock.calls).toEqual([
      ["[demo] provider a failed read: a value that cannot be shown"],
      ["[demo] provider b failed read: Symbol(odd)"],
    ]);
  });
});

describe("collection orchestrator", () => {
  test("pushes the disallowed sources into the query and drops an item naming one", async () => {
    const a = provider("a", [
      { id: "ok", sources: ["src-a"] },
      { id: "merged", sources: ["src-a", "src-x"] },
    ]);
    const items = collection(ctxWith([a], ["src-x"]));

    const answer = await items.read(BBOX, { hint: "h", excludedSourceIds: ["src-y"] });

    expect(answer.items.map((i) => i.id)).toEqual(["ok"]);
    expect(vi.mocked(a.list).mock.calls[0]?.[1]).toEqual({
      hint: "h",
      excludedSourceIds: ["src-y", "src-x"],
    });
  });

  test("a failing provider sets unavailable and area wins over it", async () => {
    const lines: string[] = [];
    const far = provider("far", [{ id: "far:1", sources: ["s"] }], {
      coverage: { bbox: [2, 48, 3, 49] },
    });
    const items = collection(
      ctxWith(
        [
          provider("a", [{ id: "a:1", sources: ["s"] }], {
            coverage: { bbox: [8, 48.5, 9, 49.5] },
          }),
          provider("down", new Error("down")),
          far,
        ],
        undefined,
        lines,
      ),
    );

    expect(await items.read(BBOX)).toEqual({
      items: [{ id: "a:1", sources: ["s"] }],
      partial: "unavailable",
    });
    await items.read(BBOX);
    expect(far.list).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.startsWith("warn"))).toEqual([
      "warn [test] provider down failed list: down",
    ]);

    const withArea = collection(
      ctxWith([
        provider("down", new Error("down")),
        provider("part", [], {
          list: vi.fn(async () => ({ items: [], partial: "area" as const })),
        }),
      ]),
    );
    expect((await withArea.read(BBOX)).partial).toBe("area");
  });

  test("with no provider the read is empty", async () => {
    expect(await collection(ctxWith([])).read(BBOX)).toEqual({ items: [] });
  });

  test("handles more than 150,000 items without stack overflow and preserves provider order", async () => {
    const count = 160_000;
    const singleItems: Item[] = new Array(count);
    for (let i = 0; i < count; i++) {
      singleItems[i] = { id: `p1:${i}`, sources: ["src-a"] };
    }
    const singleProvider = provider("p1", singleItems);
    const singleAnswer = await collection(ctxWith([singleProvider])).read(BBOX);
    expect(singleAnswer.items).toHaveLength(count);
    expect(singleAnswer.items[0]?.id).toBe("p1:0");
    expect(singleAnswer.items[count - 1]?.id).toBe(`p1:${count - 1}`);
    // Returned array must be detached from the provider's internal array.
    expect(singleAnswer.items).not.toBe(singleItems);
    singleAnswer.items.pop();
    expect(singleItems).toHaveLength(count);

    const halfA = singleItems.slice(0, 80_000);
    const halfB: Item[] = new Array(80_000);
    for (let i = 0; i < 80_000; i++) {
      halfB[i] = { id: `p2:${i}`, sources: i % 2 === 0 ? ["src-b"] : ["src-blocked"] };
    }
    const multiUnfiltered = await collection(
      ctxWith([provider("p1", halfA), provider("p2", halfB)]),
    ).read(BBOX);
    expect(multiUnfiltered.items).toHaveLength(160_000);
    expect(multiUnfiltered.items[0]?.id).toBe("p1:0");
    expect(multiUnfiltered.items[79_999]?.id).toBe("p1:79999");
    expect(multiUnfiltered.items[80_000]?.id).toBe("p2:0");
    expect(multiUnfiltered.items[159_999]?.id).toBe("p2:79999");

    const multiFiltered = await collection(
      ctxWith([provider("p1", halfA), provider("p2", halfB)], ["src-blocked"]),
    ).read(BBOX);
    expect(multiFiltered.items).toHaveLength(120_000);
    expect(multiFiltered.items[80_000]?.id).toBe("p2:0");
    expect(multiFiltered.items[80_001]?.id).toBe("p2:2");
  });
});

test("deduplicates each outage reason, logs recovery once, and reports a later outage", async () => {
  const lines: string[] = [];
  let failure: Error | null = new Error("upstream401");
  const flaky = provider("flaky", [], {
    list: vi.fn(async () => {
      if (failure) throw failure;
      return { items: [] };
    }),
  });
  const items = collection(ctxWith([flaky], undefined, lines));
  const warnings = () => lines.filter((line) => line.startsWith("warn"));

  await items.read(BBOX);
  await items.read(BBOX);
  expect(warnings()).toEqual(["warn [test] provider flaky failed list: upstream401"]);

  failure = new Error("ECONNREFUSED");
  await items.read(BBOX);
  await items.read(BBOX);
  expect(warnings()).toEqual([
    "warn [test] provider flaky failed list: upstream401",
    "warn [test] provider flaky failed list: ECONNREFUSED",
  ]);

  failure = null;
  await items.read(BBOX);
  await items.read(BBOX);
  expect(lines.filter((line) => line.startsWith("info"))).toEqual([
    "info [test] provider flaky recovered",
  ]);

  failure = new Error("ECONNREFUSED");
  await items.read(BBOX);
  expect(warnings()).toHaveLength(3);
  expect(warnings().at(-1)).toBe("warn [test] provider flaky failed list: ECONNREFUSED");
});
