import type { Logger } from "@openmapx/integration-framework";
import { beforeEach, describe, expect, it, vi } from "vitest";

const serverMocks = vi.hoisted(() => ({ readVenueWebsite: vi.fn() }));

vi.mock("@openmapx/core/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/server")>()),
  readVenueWebsite: serverMocks.readVenueWebsite,
}));

import { extractOfficialBookingUrl, fetchOfficialBookingUrl } from "./official.js";

const dates = { checkIn: "2026-06-10", checkOut: "2026-06-12", adults: 2, rooms: 1 };
const log = { debug: vi.fn() } as unknown as Logger;

beforeEach(() => {
  serverMocks.readVenueWebsite.mockReset();
});

describe("extractOfficialBookingUrl", () => {
  it("fills a schema.org ReserveAction urlTemplate", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Hotel",
      name: "Test Hotel",
      potentialAction: {
        "@type": "ReserveAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: "https://book.testhotel.com/?in={checkin}&out={checkout}",
        },
      },
    })}</script>`;
    expect(extractOfficialBookingUrl(html, "https://www.testhotel.com/", dates)).toBe(
      "https://book.testhotel.com/?in=2026-06-10&out=2026-06-12",
    );
  });

  it("detects a SynXis booking-engine link and appends dates", () => {
    const html = `<a href="https://be.synxis.com/?hotel=12345&chain=10">Book now</a>`;
    const url = extractOfficialBookingUrl(html, "https://www.grandhotel.com/", dates);
    expect(url).toContain("https://be.synxis.com/?hotel=12345");
    expect(url).toContain("arrive=2026-06-10");
    expect(url).toContain("depart=2026-06-12");
  });

  it("passes through a property-specific engine link without inventing params", () => {
    const html = `<iframe src="https://app.mews.com/distributor/abcdef"></iframe>`;
    expect(extractOfficialBookingUrl(html, "https://hotel.example/", dates)).toBe(
      "https://app.mews.com/distributor/abcdef",
    );
  });

  it("returns null when the page has no official booking link", () => {
    expect(
      extractOfficialBookingUrl(`<a href="/about">About us</a>`, "https://x.example/", dates),
    ).toBeNull();
  });
});

describe("official hotel website acquisition", () => {
  it("resolves relative booking targets against the final redirected URL", async () => {
    serverMocks.readVenueWebsite.mockResolvedValue({
      html: `<script type="application/ld+json">${JSON.stringify({
        "@type": "Hotel",
        potentialAction: { "@type": "ReserveAction", target: { url: "/official-booking" } },
      })}</script>`,
      url: "https://redirected.hotel.example/stay",
    });
    const { signal } = new AbortController();
    await expect(
      fetchOfficialBookingUrl("https://hotel.example", dates, log, signal),
    ).resolves.toBe("https://redirected.hotel.example/official-booking");
    expect(serverMocks.readVenueWebsite).toHaveBeenCalledWith("https://hotel.example", { signal });
  });

  it("finds nothing on a page that robots.txt excludes", async () => {
    serverMocks.readVenueWebsite.mockResolvedValue(null);
    await expect(fetchOfficialBookingUrl("https://hotel.example", dates, log)).resolves.toBeNull();
  });

  it("rejects when the homepage could not be read, so no absence is cached", async () => {
    serverMocks.readVenueWebsite.mockRejectedValue(new Error("not allowed"));
    await expect(fetchOfficialBookingUrl("https://hotel.example", dates, log)).rejects.toThrow(
      "not allowed",
    );
  });
});
