import { afterEach, expect, it, vi } from "vitest";

vi.mock("@openmapx/core/server-api", async (original) => ({
  ...(await original<typeof import("@openmapx/core/server-api")>()),
  serverApiUrl: () => "https://share-server.example",
}));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("./SharedTripClient", () => ({ SharedTripClient: () => null }));
vi.mock("./SharedViewClient", () => ({ SharedViewClient: () => null }));

import SharedPage, { generateMetadata } from "./page";

afterEach(() => vi.unstubAllGlobals());
it("maps malformed successful public replies to unavailable metadata", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({}, { headers: { "cache-control": "no-store" } })),
  );
  await expect(
    generateMetadata({ params: Promise.resolve({ token: "A".repeat(43) }) }),
  ).resolves.toMatchObject({ title: "OpenMapX" });
});

it("carries nothing of a trip but its link: no title, preview or page names the traveller or a place", async () => {
  const trip = {
    type: "trip",
    status: "active",
    ownerName: "Alex",
    position: { lat: 50.25, lng: 8.75 },
    positionAt: "2026-06-01T12:00:00.000Z",
    destination: { lat: 51.25, lng: 9.75 },
    mode: "driving",
    arrivalAt: null,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(trip, { headers: { "cache-control": "no-store" } })),
  );
  const token = "B".repeat(43);
  const params = Promise.resolve({ token });
  await expect(generateMetadata({ params })).resolves.toEqual({
    title: "sharedTrip | OpenMapX",
    robots: { index: false, follow: false },
  });
  // What the server hands to the browser's part of the page is written into the page.
  expect((await SharedPage({ params })).props).toEqual({ token });
});
