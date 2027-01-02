import type { Logger } from "@openmapx/integration-framework";
import { beforeEach, describe, expect, it, vi } from "vitest";

const serverMocks = vi.hoisted(() => ({ readVenueWebsite: vi.fn() }));

vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  readVenueWebsite: serverMocks.readVenueWebsite,
}));

import {
  extractOrderLinks,
  extractOrderUrl,
  isDeliveryProviderWebsite,
  resolveRestaurantLinks,
} from "./menu.js";

const PAGE = "https://restaurant.example/";
const log = { debug: vi.fn() } as unknown as Logger;
const pageIs = (html: string, url = PAGE) =>
  serverMocks.readVenueWebsite.mockResolvedValue({ html, url });

beforeEach(() => {
  serverMocks.readVenueWebsite.mockReset();
});

describe("restaurant order-link discovery", () => {
  it("identifies provider storefronts that must not be crawled", () => {
    expect(isDeliveryProviderWebsite("https://wolt.com/en/deu/aachen/restaurant/test")).toBe(true);
    expect(isDeliveryProviderWebsite("https://subdomain.ubereats.com/store/test/123")).toBe(true);
    expect(isDeliveryProviderWebsite("https://deliveroo.co.uk/menu/a/b/c")).toBe(true);
    expect(isDeliveryProviderWebsite("https://foodpanda.com.tw/restaurant/test/test")).toBe(true);
    expect(isDeliveryProviderWebsite("https://rappi.com.ar/restaurantes/test")).toBe(true);
    expect(isDeliveryProviderWebsite("https://restaurant.example/menu")).toBe(false);
  });

  it("accepts a strongly signalled first-party order subdomain", () => {
    const html = '<a href="https://order.losteria.net/aachen_kapuzinergraben">Jetzt bestellen</a>';
    expect(extractOrderUrl(html, "https://losteria.net/aachen")).toBe(
      "https://order.losteria.net/aachen_kapuzinergraben",
    );
  });

  it("accepts a same-origin order path", () => {
    expect(
      extractOrderUrl(
        '<a href="/online-bestellen">Online bestellen</a>',
        "https://restaurant.example/",
      ),
    ).toBe("https://restaurant.example/online-bestellen");
  });

  it("rejects provider links and weak unrelated cross-domain links", () => {
    expect(
      extractOrderUrl(
        '<a href="https://wolt.com/en/deu/aachen/restaurant/x">Order now</a>',
        "https://restaurant.example/",
      ),
    ).toBeNull();
    expect(
      extractOrderUrl(
        '<a href="https://tickets.example/buy">Buy tickets</a>',
        "https://restaurant.example/",
      ),
    ).toBeNull();
  });

  it("returns strongly labelled provider links separately", () => {
    const links = extractOrderLinks(
      '<a href="https://wolt.com/en/deu/aachen/restaurant/test">Order now</a>',
      "https://restaurant.example/",
    );
    expect(links.directOrderUrl).toBeNull();
    expect(links.providerOrderUrls).toEqual(["https://wolt.com/en/deu/aachen/restaurant/test"]);
  });
});

describe("restaurant website acquisition", () => {
  it("reports the website unreachable, with no links, when it could not be read", async () => {
    serverMocks.readVenueWebsite.mockRejectedValue(new Error("timeout"));
    await expect(resolveRestaurantLinks(PAGE, log)).resolves.toEqual({
      menu: null,
      orderUrl: null,
      providerOrderUrls: [],
      unreachable: true,
    });
  });

  it("finds nothing on a page that robots.txt excludes", async () => {
    serverMocks.readVenueWebsite.mockResolvedValue(null);
    await expect(resolveRestaurantLinks(PAGE, log)).resolves.toEqual({
      menu: null,
      orderUrl: null,
      providerOrderUrls: [],
    });
  });

  it("resolves links against the page a redirect led to", async () => {
    pageIs('<a href="karte">Speisekarte</a>', "https://www.restaurant.example/de/");
    const { menu } = await resolveRestaurantLinks(PAGE, log);
    expect(menu?.menuUrl).toBe("https://www.restaurant.example/de/karte");
  });

  it("passes on cancellation and never reads a delivery platform", async () => {
    pageIs("");
    const { signal } = new AbortController();
    await resolveRestaurantLinks(PAGE, log, signal);
    const [website, options] = serverMocks.readVenueWebsite.mock.calls[0] ?? [];
    expect(website).toBe(PAGE);
    expect(options.signal).toBe(signal);
    expect(options.exclude(new URL("https://wolt.com/en/deu/aachen/restaurant/x"))).toBe(true);
    expect(options.exclude(new URL(PAGE))).toBe(false);
  });
});

describe("homepage parsing", () => {
  const linksOf = (html: string) => {
    pageIs(html);
    return resolveRestaurantLinks(PAGE, log);
  };

  it("reads links with nested markup, other attributes and entities", async () => {
    const result = await linksOf(`
      <abbr href="/no">menu</abbr>
      <A class="nav" data-href="/other" HREF = '/karte.pdf'><svg><path d=""/></svg>
        <span>Unsere</span> Men&uuml;</A>
      <a href="/bestellen">Jetzt <b>bestellen</b></a>`);
    expect(result).toMatchObject({
      menu: { menuUrl: `${PAGE}karte.pdf`, source: "pdf" },
      orderUrl: `${PAGE}bestellen`,
    });
  });

  it("ends a link left open at the next link", async () => {
    const result = await linksOf('<a href="/contact">Contact <a href="/menu">Menu</a>');
    expect(result.menu).toEqual({
      menuUrl: `${PAGE}menu`,
      source: "heuristic",
      format: "html",
    });
  });

  it("prefers the menu named in JSON-LD", async () => {
    const result = await linksOf(`<script>if (1 < 2) go()</script>
      <SCRIPT type='application/ld+json'>\u00a0{"mainEntity":{"hasMenu":"/m"}}\u00a0</SCRIPT>
      <a href="/menu">Menu</a>`);
    expect(result.menu).toEqual({ menuUrl: `${PAGE}m`, source: "jsonld", format: "html" });
  });

  it.each([
    ["links left open", '<a href="/x">'],
    ["link tags without an end", "<a "],
    ["quoted addresses without an end", "<a href='"],
    ["JSON-LD blocks left open", '<script type="application/ld+json">'],
    ["script tags without an end", "<script "],
    ["tag openers inside a link", "<", '<a href="/x">'],
    ["entities without an end", "&a", '<a href="/x">'],
  ])("reads a full-size page of %s without stalling", async (_name, unit, prefix = "") => {
    const html = (prefix + unit.repeat(800_000 / unit.length)).slice(0, 800_000);
    const started = performance.now();
    await linksOf(html);
    // Rescanning the page from every occurrence takes far longer than this.
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("menu route caching", () => {
  async function menuRoute(config = { onlineLookup: true }) {
    const { createMockIntegrationContext, createFencedMemoryCache, createRecordingReply } =
      await import("@openmapx/integration-framework/testing");
    const { setup } = await import("./index.js");
    const cache = createFencedMemoryCache();
    const ctx = createMockIntegrationContext({ cache, config });
    setup(ctx);
    const route = ctx.registered.routes.find((candidate) => candidate.path === "/menu");
    if (!route) throw new Error("no /menu route");
    const call = async () => {
      const { reply, result } = createRecordingReply();
      await route.handler(
        {
          query: { website: "https://restaurant.example" },
          params: {},
          body: undefined,
          clientKey: "c",
          headers: {},
        },
        reply,
      );
      return result;
    };
    return { cache, call };
  }

  it("keeps an unreadable website for minutes, not as a day of no menu", async () => {
    serverMocks.readVenueWebsite.mockRejectedValue(new Error("timeout"));
    const { cache, call } = await menuRoute();
    const result = await call();
    expect(result.status).toBe(204);
    expect(result.headers["cache-control"]).toBe("no-cache");
    expect(cache.ttls.get("menu:https://restaurant.example/")).toBe(15 * 60);
  });

  it("keeps a read website without a menu for a day", async () => {
    pageIs("<p>No links here</p>");
    const { cache, call } = await menuRoute();
    expect((await call()).status).toBe(204);
    expect(cache.ttls.get("menu:https://restaurant.example/")).toBe(24 * 60 * 60);
  });

  it("reads no website while the lookup is switched off", async () => {
    const { call } = await menuRoute({ onlineLookup: false });
    expect((await call()).status).toBe(204);
    expect(serverMocks.readVenueWebsite).not.toHaveBeenCalled();
  });
});
