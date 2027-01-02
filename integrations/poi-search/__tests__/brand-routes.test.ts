import { getBrandByQid, suggestBrands } from "@openmapx/brands";
import { brandToFilter, validateOverpassFilter } from "@openmapx/core";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import { installPhotoProjection } from "@openmapx/integration-photos/media";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { setup } from "../index";
import manifest from "../manifest.json";

type RouteHandler = (
  req: { query: Record<string, string | undefined>; params: Record<string, string | undefined> },
  reply: FakeReply,
) => Promise<void> | void;

interface FakeReply {
  header: (k: string, v: string) => FakeReply;
  send: (p: unknown) => FakeReply;
  status: (n: number) => FakeReply;
  payload: unknown;
  statusCode: number;
  headers: Record<string, string>;
}

function makeReply(): FakeReply {
  const reply: FakeReply = {
    payload: undefined,
    statusCode: 200,
    headers: {},
    header(k, v) {
      reply.headers[k] = v;
      return reply;
    },
    send(p) {
      reply.payload = p;
      return reply;
    },
    status(n) {
      reply.statusCode = n;
      return reply;
    },
  };
  return reply;
}

function makeCtx(): HostIntegrationContext & { routes: Map<string, RouteHandler> } {
  const routes = new Map<string, RouteHandler>();
  const ctx = {
    manifest,
    config: { brandLogos: true },
    registerSearchSuggestionProvider() {},
    registerRoute(_method: string, path: string, handler: RouteHandler) {
      routes.set(path, handler);
    },
    getIntegrationsByDomain: () => [],
    getRequiredService: () => ({}),
    cache: {
      async withCache<T>(_k: string, _ttl: number, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    routes,
  } as unknown as HostIntegrationContext & { routes: Map<string, RouteHandler> };
  return ctx;
}

describe("GET /brand-suggest route", () => {
  it("returns empty matches for a query shorter than 2 chars", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand-suggest");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: { q: "a" }, params: {} }, reply);

    expect(reply.payload).toEqual({ matches: [] });
    expect(reply.headers["Cache-Control"]).toBe("public, max-age=60");
  });

  it("returns empty matches when q is missing", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand-suggest");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: {}, params: {} }, reply);

    expect(reply.payload).toEqual({ matches: [] });
  });

  it("returns matches for a known chain and sets the long-lived cache header", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand-suggest");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: { q: "aldi", country: "de" }, params: {} }, reply);

    const payload = reply.payload as { matches: Array<{ qid: string }> };
    expect(payload.matches.length).toBeGreaterThan(0);
    expect(reply.headers["Cache-Control"]).toBe("public, max-age=3600");
  });

  it("ignores a malformed country code rather than rejecting the request", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand-suggest");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: { q: "starbucks", country: "not-a-country" }, params: {} }, reply);

    expect(reply.statusCode).toBe(200);
    const payload = reply.payload as { matches: unknown[] };
    expect(payload.matches.length).toBeGreaterThan(0);
  });
});

describe("GET /brand/:qid route", () => {
  it("400s for a malformed QID", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand/:qid");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: {}, params: { qid: "not-a-qid" } }, reply);

    expect(reply.statusCode).toBe(400);
    expect(reply.payload).toEqual({ error: "Invalid Wikidata QID" });
  });

  it("400s when the qid param is missing", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand/:qid");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: {}, params: {} }, reply);

    expect(reply.statusCode).toBe(400);
  });

  it("404s for a well-formed but unknown QID", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const handler = ctx.routes.get("/brand/:qid");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();

    await handler({ query: {}, params: { qid: "Q00000000" } }, reply);

    expect(reply.statusCode).toBe(404);
    expect(reply.payload).toEqual({ error: "Unknown brand: Q00000000" });
  });

  it("200s with the brand entry and the day-long cache header for a known QID", async () => {
    const ctx = makeCtx();
    setup(ctx);
    const suggestHandler = ctx.routes.get("/brand-suggest");
    if (!suggestHandler) throw new Error("handler not registered");
    const suggestReply = makeReply();
    await suggestHandler({ query: { q: "starbucks", country: "us" }, params: {} }, suggestReply);
    const qid = nth((suggestReply.payload as { matches: Array<{ qid: string }> }).matches, 0).qid;

    const handler = ctx.routes.get("/brand/:qid");
    if (!handler) throw new Error("handler not registered");
    const reply = makeReply();
    await handler({ query: {}, params: { qid } }, reply);

    expect(reply.statusCode).toBe(200);
    const entry = reply.payload as { qid: string; name: string; matchNames: string[] };
    expect(entry.qid).toBe(qid);
    expect(entry.qid).toMatch(/^Q\d+$/);
    expect(entry.name.toLowerCase()).toContain("starbucks");
    expect(entry.matchNames.length).toBeGreaterThan(0);
    expect(reply.headers["Cache-Control"]).toBe("public, max-age=86400");
  });
});

describe("brand catalog behind the routes", () => {
  it("clamps the limit to 20", () => {
    expect(suggestBrands("bank", undefined, 500)).toHaveLength(20);
  });

  it("produces suggestions whose compiled filters all pass validation", () => {
    const matches = suggestBrands("aldi", "de", 5);
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      const result = validateOverpassFilter(brandToFilter(match));
      expect(result.ok).toBe(true);
    }
  });
});

describe("GET /brand/:qid/logo-attribution per-file receipt", () => {
  it("returns the complete exact-file credit DTO using host HTTP", async () => {
    const entry = getBrandByQid(nth(suggestBrands("starbucks", "us", 1), 0).qid);
    if (!entry) throw new Error("known catalog brand missing");
    const ctx = makeCtx();
    const get = vi.fn(async () => ({
      query: {
        pages: {
          1: {
            title: `File:${entry.logoFile}`,
            imageinfo: [
              {
                url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Logo.svg",
                mime: "image/svg+xml",
                extmetadata: {
                  Artist: { value: "Logo creator" },
                  LicenseShortName: { value: "CC BY 4.0" },
                  LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
                  Credit: { value: "Mandatory logo notice" },
                },
              },
            ],
          },
        },
      },
    }));
    Object.assign(ctx, { http: { get } });
    setup(ctx);
    const reply = makeReply();
    await ctx.routes.get("/brand/:qid/logo-attribution")?.(
      { query: {}, params: { qid: entry.qid } },
      reply,
    );
    expect(reply.statusCode).toBe(200);
    expect(reply.payload).toMatchObject({
      logoFile: entry.logoFile,
      source: "wikimedia-commons",
      author: "Logo creator",
      licensing: licensingFromDeclaration("CC BY 4.0", undefined, "Commons file", "imagery"),
      sourceDescription: "Mandatory logo notice",
      contributors: [
        expect.objectContaining({
          sourceId: "wikimedia-commons",
          attributionText: expect.stringContaining("Mandatory logo notice"),
        }),
      ],
    });
    expect(get).toHaveBeenCalledWith(
      expect.stringContaining("commons.wikimedia.org/w/api.php"),
      expect.objectContaining({ timeoutMs: 4000 }),
    );

    // The image proxy refuses a logo without the host's reference to it.
    let permitted = true;
    installPhotoProjection((photo, owner) =>
      permitted ? { ...photo, url: `${photo.url}#${owner}` } : null,
    );
    onTestFinished(() => installPhotoProjection((photo) => photo));
    const logo = async () => {
      const answer = makeReply();
      await ctx.routes.get("/brand/:qid/logo-attribution")?.(
        { query: {}, params: { qid: entry.qid } },
        answer,
      );
      return answer;
    };
    const signed = await logo();
    expect(signed.payload).toMatchObject({
      logoFile: entry.logoFile,
      url: expect.stringMatching(/#poi-search$/),
    });
    expect(signed.headers["Cache-Control"]).toBe("private, no-store");
    permitted = false;
    expect((await logo()).statusCode).toBe(503);
  });
  it("needs no other integration that asks Commons", async () => {
    const entry = getBrandByQid(nth(suggestBrands("starbucks", "us", 1), 0).qid);
    if (!entry) throw new Error("known catalog brand missing");
    const ctx = makeCtx();
    const get = vi.fn(async () => ({ query: { pages: {} } }));
    Object.assign(ctx, {
      http: { get },
      // Photos linked in OpenStreetMap are off, and nothing else asks Commons.
      getDisallowedSourceIds: async () => new Set(["wikimedia-commons"]),
    });
    setup(ctx);
    await ctx.routes.get("/brand/:qid/logo-attribution")?.(
      { query: {}, params: { qid: entry.qid } },
      makeReply(),
    );
    expect(get).toHaveBeenCalledOnce();
  });
  it("asks nobody for a logo while brand logos are switched off", async () => {
    const entry = getBrandByQid(nth(suggestBrands("starbucks", "us", 1), 0).qid);
    if (!entry) throw new Error("known catalog brand missing");
    const ctx = makeCtx();
    const get = vi.fn();
    Object.assign(ctx, { config: { brandLogos: false }, http: { get } });
    setup(ctx);
    const reply = makeReply();
    await ctx.routes.get("/brand/:qid/logo-attribution")?.(
      { query: {}, params: { qid: entry.qid } },
      reply,
    );
    expect(reply.statusCode).not.toBe(200);
    expect(get).not.toHaveBeenCalled();
  });
  it("does not cache or advertise an incomplete file as a successful logo", async () => {
    const entry = getBrandByQid(nth(suggestBrands("starbucks", "us", 1), 0).qid);
    if (!entry) throw new Error("known catalog brand missing");
    const ctx = makeCtx();
    Object.assign(ctx, { http: { get: async () => ({ query: { pages: {} } }) } });
    setup(ctx);
    const reply = makeReply();
    await ctx.routes.get("/brand/:qid/logo-attribution")?.(
      { query: {}, params: { qid: entry.qid } },
      reply,
    );
    expect(reply.statusCode).toBe(503);
    expect(reply.headers["Cache-Control"]).toBe("no-store");
  });
});

describe("brand catalogue field receipts", () => {
  it("captures the actual NSI supplier before caching, without attributing logo bytes from a filename", async () => {
    const ctx = makeCtx();
    Object.assign(ctx, { manifest: structuredClone(manifest) });
    const source = ctx.manifest.dataSources?.[0];
    if (!source) throw new Error("manifest source missing");
    const originalName = source.name;
    const pending = Promise.withResolvers<void>();
    Object.assign(ctx, {
      cache: {
        withCache: async (_key: string, _ttl: number, load: () => Promise<unknown>) => {
          await pending.promise;
          return load();
        },
      },
    });
    setup(ctx);
    const reply = makeReply();
    const task = ctx.routes.get("/brand-suggest")?.(
      { query: { q: "starbucks" }, params: {} },
      reply,
    );
    source.name = "Later catalogue name";
    pending.resolve();
    await task;
    const row = nth(
      (
        reply.payload as {
          matches: Array<{
            contributors: Array<{ sourceId: string; name: string }>;
            fieldContributors: Record<string, unknown>;
          }>;
        }
      ).matches,
      0,
    );
    expect(row.contributors).toContainEqual(
      expect.objectContaining({ sourceId: "name-suggestion-index", name: originalName }),
    );
    expect(row.contributors).toContainEqual(
      expect.objectContaining({ sourceId: "wikidata", name: "Wikidata" }),
    );
    expect(row.fieldContributors.name).toEqual(row.contributors);
    expect(row.contributors.some((receipt) => receipt.sourceId.includes("commons"))).toBe(false);
  });
});

it("preserves an explicitly empty catalogue receipt rather than borrowing current manifest credit", async () => {
  const entry = getBrandByQid(nth(suggestBrands("starbucks", "us", 1), 0).qid);
  if (!entry) throw new Error("known catalog brand missing");
  const old = entry.contributors;
  const oldFields = entry.fieldContributors;
  entry.contributors = [];
  entry.fieldContributors = { name: [] };
  try {
    const ctx = makeCtx();
    setup(ctx);
    const reply = makeReply();
    await ctx.routes.get("/brand/:qid")?.({ query: {}, params: { qid: entry.qid } }, reply);
    expect(reply.payload).toMatchObject({ contributors: [], fieldContributors: { name: [] } });
  } finally {
    if (old === undefined) delete entry.contributors;
    else entry.contributors = old;
    entry.fieldContributors = oldFields;
  }
});
