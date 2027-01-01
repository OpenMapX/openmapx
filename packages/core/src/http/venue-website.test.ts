import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), fetch: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  Agent: vi.fn(function PinnedAgent() {
    return { close: async () => {}, destroy: async () => {} };
  }),
  fetch: mocks.fetch,
}));

import { installScopedRequestGuard } from "./fetchJson";
import { safeFetchText } from "./safe-download";
import { readVenueWebsite, venueWebsiteUrl } from "./venue-website";

type Answer = { status?: number; type?: string; location?: string; body?: string } | Error;
let site: Record<string, Answer>;
const requested = () => mocks.fetch.mock.calls.map(([url]) => String(url));

beforeEach(() => {
  site = {};
  mocks.lookup.mockResolvedValue([{ address: "93.184.215.14", family: 4 }]);
  mocks.fetch.mockImplementation(async (url: unknown) => {
    const answer = site[String(url)] ?? { status: 404 };
    if (answer instanceof Error) throw answer;
    return new Response(answer.body ?? "", {
      status: answer.status ?? 200,
      headers: {
        "content-type": answer.type ?? "text/html",
        ...(answer.location ? { location: answer.location } : {}),
      },
    });
  });
});
afterEach(() => vi.resetAllMocks());

describe("venueWebsiteUrl", () => {
  it.each([
    ["restaurant.example", "https://restaurant.example/"],
    ["http://restaurant.example/de#menu", "https://restaurant.example/de"],
    ["http://restaurant.example:80", "https://restaurant.example/"],
    ["https://restaurant.example:8443", null],
    ["https://user:secret@restaurant.example", null],
    ["mailto:info@restaurant.example", null],
    ["", null],
  ])("reads %s as %s", (website, expected) => {
    expect(venueWebsiteUrl(website)).toBe(expected);
  });
});

describe("readVenueWebsite", () => {
  it("reads the homepage after robots.txt, over HTTPS and without visitor data", async () => {
    site["https://restaurant.example/"] = { body: "<p>Hi</p>" };
    await expect(readVenueWebsite("http://restaurant.example")).resolves.toEqual({
      html: "<p>Hi</p>",
      url: "https://restaurant.example/",
    });
    expect(requested()).toEqual([
      "https://restaurant.example/robots.txt",
      "https://restaurant.example/",
    ]);
    for (const [, init] of mocks.fetch.mock.calls)
      expect([...new Headers(init.headers).keys()].sort()).toEqual(["accept", "user-agent"]);
  });

  it("follows a redirect and checks robots.txt of the site it leads to", async () => {
    site["https://restaurant.example/"] = {
      status: 301,
      location: "http://www.restaurant.example/de",
    };
    site["https://www.restaurant.example/de"] = { body: "home" };
    await expect(readVenueWebsite("restaurant.example")).resolves.toEqual({
      html: "home",
      url: "https://www.restaurant.example/de",
    });
    site["https://www.restaurant.example/robots.txt"] = { body: "User-agent: *\nDisallow: /" };
    mocks.fetch.mockClear();
    await expect(readVenueWebsite("restaurant.example")).resolves.toBeNull();
    expect(requested()).not.toContain("https://www.restaurant.example/de");
  });

  it("does not contact a site the caller excludes", async () => {
    site["https://restaurant.example/"] = { status: 302, location: "https://delivery.example/x" };
    const exclude = (url: URL) => url.hostname === "delivery.example";
    await expect(readVenueWebsite("restaurant.example", { exclude })).resolves.toBeNull();
    expect(requested().some((url) => url.includes("delivery.example"))).toBe(false);
  });

  it("rejects when the site or its robots.txt fails, so an outage is not an empty answer", async () => {
    site["https://restaurant.example/"] = { status: 503 };
    await expect(readVenueWebsite("restaurant.example")).rejects.toThrow("503");
    site["https://restaurant.example/"] = { body: "home" };
    site["https://restaurant.example/robots.txt"] = { status: 500 };
    await expect(readVenueWebsite("restaurant.example")).rejects.toThrow("500");
  });

  it("rejects endless redirects and pages that are not text", async () => {
    site["https://restaurant.example/"] = { status: 302, location: "/" };
    await expect(readVenueWebsite("restaurant.example")).rejects.toThrow("Too many redirects");
    site["https://restaurant.example/"] = { type: "image/png" };
    await expect(readVenueWebsite("restaurant.example")).rejects.toThrow("content type");
  });

  it("refuses a website or redirect on a private address", async () => {
    mocks.lookup.mockImplementation(async (host: string) => [
      { address: host === "internal.example" ? "10.0.0.5" : "93.184.215.14", family: 4 },
    ]);
    await expect(readVenueWebsite("internal.example")).rejects.toThrow();
    expect(mocks.fetch).not.toHaveBeenCalled();
    site["https://restaurant.example/"] = { status: 302, location: "https://internal.example/" };
    await expect(readVenueWebsite("restaurant.example")).rejects.toThrow();
    expect(requested().some((url) => url.includes("internal.example"))).toBe(false);
  });

  it("keeps the first 800,000 bytes of a long page", async () => {
    site["https://restaurant.example/"] = { body: "x".repeat(900_000) };
    expect((await readVenueWebsite("restaurant.example"))?.html).toHaveLength(800_000);
  });

  it("stops when the caller cancels", async () => {
    const signal = AbortSignal.abort(new Error("left"));
    await expect(readVenueWebsite("restaurant.example", { signal })).rejects.toThrow("left");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("names its purpose to the host for every request, which other reads cannot borrow", async () => {
    const seen: unknown[] = [];
    const release = installScopedRequestGuard((url, method, purpose) => {
      seen.push([url.href, method, purpose]);
      return purpose === "venue-website";
    });
    try {
      site["https://restaurant.example/"] = {
        status: 301,
        location: "https://www.restaurant.example/",
      };
      site["https://www.restaurant.example/"] = { body: "home" };
      await expect(readVenueWebsite("restaurant.example")).resolves.toMatchObject({ html: "home" });
      for (const url of requested()) expect(seen).toContainEqual([url, "GET", "venue-website"]);
      await expect(safeFetchText("https://restaurant.example/")).rejects.toThrow("not authorized");
    } finally {
      release();
    }
  });
});
