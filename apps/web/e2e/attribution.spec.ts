import brightSky from "../../../integrations/weather-bright-sky/manifest.json";
import { DIRECTIONS_URL, expect, test } from "./support";

const sources = [
  "City archive",
  "Regional network",
  "Street survey",
  "Road register",
  "Open timetable",
].map((name, index) => ({
  name,
  sourceId: "fixture-" + index,
  url: "https://source.example/" + index,
  modified: true,
  retrievedAt: "2026-03-07T10:00:00Z",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "Route segments",
        license: { kind: "spdx", expression: "CC-BY-4.0" },
        notice: "Survey " + index,
      },
    ],
  },
}));
for (const width of [390, 1280, 320, 440, 844, 1440]) {
  test("route credits remain reachable at " + width + "px", async ({ page }) => {
    const german = width === 1440;
    const name = german ? "Quellen" : "Credits";
    const publisher = "Landesamt für Vermessung und Geoinformation Hamburg";
    if (german)
      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "de", url: "http://127.0.0.1:4311" }]);
    if (width === 440 || german) await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({
      width,
      height: width === 320 ? 640 : width === 440 ? 880 : width === 844 ? 390 : german ? 900 : 844,
    });
    await page.route("**/api/integrations/routing/directions**", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const contributors = german
        ? [
            ...sources,
            {
              name: publisher,
              sourceId: "land",
              url: "https://source.example/land",
              attributionText:
                '<a href="https://source.example/land">' +
                publisher +
                '</a> · <a href="https://source.example/record">Datenblatt</a>',
            },
          ]
        : sources;
      for (const candidate of body.routes) {
        candidate.contributors = contributors;
        for (const leg of candidate.legs) leg.contributors = contributors;
      }
      await route.fulfill({ response, json: body });
    });
    await page.goto(DIRECTIONS_URL);
    await expect(page.getByText(german ? "Beste Route" : "Best route")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const credits = page.getByRole("button", { name, exact: true });
    const map = page.getByTestId("map-attributions");
    await expect(credits).toHaveCount(1);
    await expect(map).toContainText("OpenStreetMap");
    await expect(page.getByText("City archive", { exact: false })).toHaveCount(0);
    const osm = map.getByRole("link", { name: "OpenStreetMap contributors" });
    await expect(osm).toHaveAttribute("href", "https://www.openstreetmap.org/copyright");
    await expect
      .poll(() =>
        osm.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
          );
        }),
      )
      .toBe(true);
    const content = page.locator("[data-attribution-row]").filter({
      hasNot: page.getByRole("button", { name: german ? "Kartendaten" : "Map credits" }),
    });
    if (width === 320)
      expect(
        await content.filter({ has: credits }).evaluate((el) => el.clientHeight),
      ).toBeLessThanOrEqual(48);
    if (german) {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "200%";
      });
      const row = content.filter({ has: page.getByRole("link", { name: publisher }) });
      await expect(row).toHaveCount(1);
      await expect(row.getByRole("link", { name: publisher })).toHaveAttribute(
        "href",
        "https://source.example/land",
      );
      await expect(row.getByRole("link", { name: "Datenblatt" })).toHaveAttribute(
        "href",
        "https://source.example/record",
      );
      expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await credits.scrollIntoViewIfNeeded();
    if (width === 1280) {
      // The control's larger hit area must not make either desktop bar taller.
      await expect.poll(() => map.evaluate((el) => el.closest("footer")?.clientHeight)).toBe(17);
    }
    if (width < 600) {
      await expect
        .poll(() =>
          map.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const cardBottom = Number.parseFloat(
              getComputedStyle(document.documentElement).getPropertyValue(
                "--omx-waypoint-card-bottom",
              ),
            );
            return (
              !el.closest("bottom-sheet") &&
              rect.top >= cardBottom &&
              el.scrollWidth <= el.clientWidth
            );
          }),
        )
        .toBe(true);
      await expect(page.getByText("Too many credits?", { exact: false })).toHaveCount(0);
      if (width === 390) await expect.poll(() => map.evaluate((el) => el.clientHeight)).toBe(17);
      for (const target of [osm, map.getByRole("button", { name: "Map credits" })]) {
        await expect
          .poll(() =>
            target.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              return el.contains(
                document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
              );
            }),
          )
          .toBe(true);
      }
      const layers = page.getByRole("button", { name: "Open map layer menu", includeHidden: true });
      await expect
        .poll(async () => {
          if (!(await layers.isVisible())) return true;
          const button = await layers.boundingBox();
          const strip = await map.boundingBox();
          return !button || (!!strip && button.y + button.height <= strip.y);
        })
        .toBe(true);
    }
    if (german) await credits.click({ timeout: 5000 });
    else await credits.press("Enter");
    const dialog = page.getByRole("dialog", { name });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Survey 4");
    await expect(dialog).toContainText(german ? "Daten verändert" : "data modified");
    await expect(dialog).toContainText("2026");
    await expect(dialog.getByRole("link", { name: "City archive" })).toHaveAttribute(
      "href",
      "https://source.example/0",
    );
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(credits).toBeFocused();
    if (width === 390) {
      const open = map.getByRole("button", { name: "Map credits" });
      await open.click();
      const details = page.getByRole("dialog", { name: "Map credits" });
      await expect(details).toContainText("OpenStreetMap");
      await page.keyboard.press("Escape");
      await expect(open).toBeFocused();
    }
  });
}

test("globe sky attribution follows the rendered texture", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/?map=20,0,0,0,0&globe=1");
  const map = page.getByTestId("map-attributions");
  const sky = map.getByRole("link", { name: "ESO/S. Brunier" });
  await expect(sky).toHaveAttribute("href", "https://www.eso.org/public/images/eso0932a/");
  await expect(map).toContainText("data modified");
  await map.getByRole("button", { name: "Map credits" }).click();
  const dialog = page.getByRole("dialog", { name: "Map credits" });
  await expect(dialog).toContainText("resized");
});

test("the weather card fits its linked German credit and source action in two lines", async ({
  page,
}) => {
  await page
    .context()
    .addCookies([{ name: "NEXT_LOCALE", value: "de", url: "http://127.0.0.1:4311" }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  const provider = brightSky.dataSources[0];
  if (!provider) throw new Error("Missing Bright Sky fixture");
  await page.route("**/api/integrations/weather/current**", (route) =>
    route.fulfill({
      json: {
        source: provider.sourceId,
        contributors: [
          {
            sourceId: provider.sourceId,
            name: provider.name,
            url: provider.url,
            licensing: provider.licensing,
            attributionText: provider.attribution,
            modified: true,
          },
        ],
        location: [13.4, 52.5],
        current: {
          temperature: 6,
          windSpeed: 22,
          windDirection: 225,
          humidity: 97,
          weatherCode: 63,
          isDay: true,
          time: "2026-06-01T12:00:00Z",
        },
      },
    }),
  );
  await page.goto("/?map=52.52,13.4,12,0,0");
  const source = page.getByRole("link", { name: "Deutscher Wetterdienst" });
  const card = page.locator(".MuiPaper-root").filter({ has: source });
  await expect(card).toContainText("Daten verändert");
  await expect(card.getByText("Regen", { exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const credits = card.getByRole("button", { name: "Quellen", exact: true });
  expect(await card.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(56);
  await expect(credits).toHaveText("");
  await expect(source).toHaveAttribute("href", "https://www.dwd.de/");
  await expect(card.getByRole("link", { name: "Bright Sky" })).toHaveAttribute(
    "href",
    "https://brightsky.dev/",
  );
  const target = await credits.boundingBox();
  expect(target?.height).toBeGreaterThanOrEqual(24);
  expect(target?.width).toBeGreaterThanOrEqual(24);
  await credits.press("Enter");
  await expect(page.getByRole("dialog", { name: "Quellen" })).toContainText("CC-BY-4.0");
  await page.keyboard.press("Escape");
  await expect(credits).toBeFocused();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  await expect(source).toBeVisible();
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});
