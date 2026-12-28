import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { COLORS, expect, expectMapShare, test } from "./support";

const stations = [
  "EnBW",
  "Berliner Stadtwerke",
  "Allego",
  "ubitricity",
  "Fast charge",
  "City charge",
  "Charge hub",
  "Station eight",
].map((name, index) => ({
  id: `node-${index + 100}`,
  name,
  coordinates: [13.395 + index * 0.002, 52.52 + index * 0.001],
  category: "charging_station",
  categoryLabel: "Ladestation",
  address:
    ["Chausseestraße 60", "Tieckstraße 5", "Invalidenstraße 50", "Bergstraße 21"][index] ??
    `Teststraße ${index}`,
  osmTags: { amenity: "charging_station" },
  contributors: [OPENSTREETMAP_ATTRIBUTION],
}));

test("the place sheet keeps only credits missing from the visible map as tabs change", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const osm = [OPENSTREETMAP_ATTRIBUTION];
  await page.route("**/api/integrations/search-suggestions/search**", (route) =>
    route.fulfill({
      json: {
        suggestions: [
          {
            id: "fixture-shop",
            label: "Town Hall Shop",
            sublabel: "Market Square 2",
            coordinates: [13.405, 52.52],
            type: "poi",
            confidence: 1,
            contributors: osm,
            fieldContributors: {
              label: osm,
              coordinates: osm,
              type: osm,
              sublabel: [
                {
                  sourceId: "addresses",
                  name: "Address register",
                  url: "https://city.example/addresses",
                },
              ],
            },
          },
        ],
        attributions: [],
        partial: false,
      },
    }),
  );
  await page.goto("/");
  await expectMapShare(page, COLORS.lightWater, 0.6);
  await page.getByPlaceholder("Search OpenMapX").first().fill("Town");
  await page.getByRole("option", { name: /Town Hall Shop/ }).click();
  const overview = page.getByRole("tab", { name: "Overview" });
  await expect(overview).toBeInViewport();
  const link = page.getByRole("link", { name: "OpenStreetMap contributors" });
  const address = page.getByRole("link", { name: "Address register" });
  const credits = page.getByRole("button", { name: "Credits", exact: true });
  await expect(link).toHaveCount(1);
  await expect(link).toBeInViewport();
  await expect(address).toBeInViewport();
  await expect(credits).toBeInViewport();
  await page.getByRole("tab", { name: "Info" }).click();
  await expect(address).toHaveCount(0);
  await expect(credits).toHaveCount(0);
  await expect(link).toBeInViewport();
  await overview.click();
  await expect(address).toHaveAttribute("href", "https://city.example/addresses");
  await credits.click();
  const dialog = page.getByRole("dialog", { name: "Credits" });
  await expect(dialog).toContainText("Address register");
  await expect(dialog).toContainText("ODbL-1.0");
});

for (const [width, source] of [
  [390, "map"],
  [1280, "map"],
  [390, "address"],
] as const) {
  test(`charging station credits at ${width}px with ${source} data`, async ({ page }) => {
    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "de", url: "http://127.0.0.1:4311" }]);
    await page.setViewportSize({ width, height: 844 });
    const results = stations.map((station) => ({
      ...station,
      ...(source === "address" && {
        fieldContributors: {
          name: station.contributors,
          coordinates: station.contributors,
          category: station.contributors,
          address: [
            {
              sourceId: "city-addresses",
              name: "Adressregister",
              url: "https://city.example/addresses",
            },
          ],
        },
      }),
    }));
    await page.route("**/api/integrations/poi-search/search**", (route) =>
      route.fulfill({ json: { results, partial: false } }),
    );
    await page.route("**/api/places/card-enrichment**", (route) =>
      route.fulfill({ json: { results: [] } }),
    );
    await page.goto(
      "/?map=52.52,13.4,14,0,0&panel=category&category=ev_charging&bounds=13.38,52.51,13.43,52.54",
    );
    await expect(page.getByText("EnBW", { exact: true }).first()).toBeVisible({ timeout: 8000 });
    const map = page.getByTestId("map-attributions");
    const link = page.getByRole("link", { name: "OpenStreetMap contributors" });
    await expect(link).toHaveCount(1);
    await expect(map.getByRole("link", { name: "OpenStreetMap contributors" })).toHaveAttribute(
      "href",
      "https://www.openstreetmap.org/copyright",
    );
    await expect(link).toBeInViewport();
    const button = page.getByRole("button", { name: "Quellen", exact: true });
    await expect(page.locator("[data-card-id]")).toHaveCount(stations.length);
    await expect(page.locator("[data-card-id] [data-attribution-row]")).toHaveCount(0);
    if (source === "address") {
      const address = page.getByRole("link", { name: "Adressregister" });
      await expect(address).toHaveCount(1);
      await expect(address).toBeInViewport();
      await expect(address).toHaveAttribute("href", "https://city.example/addresses");
      const sheet = page.locator("bottom-sheet").filter({ has: address });
      // The initial snap can finish after the results arrive. End is
      // idempotent and opens the content scroller at the full detent.
      await expect(async () => {
        await sheet.press("End");
        await expect(sheet).toHaveAttribute("data-sheet-state", "expanded", { timeout: 1500 });
      }).toPass({ timeout: 10000 });
      const last = page.getByText("Station eight", { exact: true }).first();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      await expect(address).toBeInViewport();
      await expect(button).toBeInViewport();
      await button.click();
      const dialog = page.getByRole("dialog", { name: "Quellen" });
      await expect(dialog).toContainText("Adressregister");
      await expect(dialog).toContainText("ODbL-1.0");
      return;
    }
    await expect(button).toHaveCount(0);
    await map.getByRole("button", { name: "Kartendaten", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Kartendaten" })).toContainText("ODbL-1.0");
  });
}
