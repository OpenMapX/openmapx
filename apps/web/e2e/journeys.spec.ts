import { COLORS, DIRECTIONS_URL, expect, expectMapShare, expectRouteDrawn, test } from "./support";

test("cold start renders the basemap with WebGL2", async ({ page }) => {
  await page.goto("/");

  const webgl2 = await page.evaluate(() =>
    Boolean(document.createElement("canvas").getContext("webgl2")),
  );
  expect(webgl2, "WebGL2 is available").toBe(true);
  await expect(page.locator("canvas.maplibregl-canvas")).toBeVisible();
  await expectMapShare(page, COLORS.lightWater, 0.9);
  await expect(page.getByText("© OpenStreetMap contributors")).toBeVisible();
});

test("search opens the place card and drops a pin", async ({ page }) => {
  await page.goto("/");
  await expectMapShare(page, COLORS.lightWater, 0.9);

  await page.getByPlaceholder("Search OpenMapX").fill("Fixture");
  await page.getByRole("option", { name: /Fixture Harbour/ }).click();

  await expect(page.getByRole("heading", { name: "Fixture Harbour, Testport" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Overview" })).toBeVisible();
  await expect(page.locator(".maplibregl-marker").first()).toBeVisible();
  await expect(page).toHaveURL(/13\.405/);
});

test("a directions link draws the route and its card", async ({ page }) => {
  await page.goto(DIRECTIONS_URL);

  await expect(page.getByText("Best route")).toBeVisible();
  await expect(page.getByText("4.2 km")).toBeVisible();
  await expect(page.getByText("14 min").first()).toBeVisible();
  await expectRouteDrawn(page);
});

test("a compact phone keeps the stop and the top of the destination pin tappable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(
    "/?panel=directions&mode=driving&waypoint=52.51,13.38,Origin&waypoint=52.52,13.40,Midstop&waypoint=52.53,13.43,Goal",
  );
  await expect(page.getByRole("button", { name: "Start", exact: true }).last()).toBeVisible();
  const markers = page.locator(".maplibregl-marker");
  await markers.filter({ hasText: /^1$/ }).click({ trial: true });
  await markers.locator("svg").click({ position: { x: 10, y: 4 }, trial: true });
});

test("style switches keep the route on the map", async ({ page }) => {
  await page.goto(DIRECTIONS_URL);
  await expectRouteDrawn(page);

  await page.emulateMedia({ colorScheme: "dark" });
  await expectMapShare(page, COLORS.darkWater, 0.5);
  await expectRouteDrawn(page);

  await page
    .getByRole("button", { name: /layers/i })
    .first()
    .click();
  await page.getByRole("button", { name: "Satellite" }).click();
  await expectMapShare(page, COLORS.satellite, 0.5);
  await expectRouteDrawn(page);

  await page.getByRole("button", { name: "Default" }).click();
  await expectMapShare(page, COLORS.darkWater, 0.5);
  await expectRouteDrawn(page);
});

test("a three-stop driving trip starts from the planner, announces and passes the intermediate stop", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const spoken: string[] = [];
    (window as unknown as { __spokenCues: string[] }).__spokenCues = spoken;
    const synth = window.speechSynthesis;
    if (synth) {
      synth.speak = (utterance: SpeechSynthesisUtterance) => {
        if (utterance.text) spoken.push(utterance.text);
        queueMicrotask(() => {
          utterance.onend?.(new Event("end") as SpeechSynthesisEvent);
        });
      };
      synth.cancel = () => {};
      synth.getVoices = () => [];
    }
  });

  // Two ~300 m eastbound legs in the fixture area, with the nav simulator enabled.
  const multiStopUrl =
    "/?panel=directions&mode=driving&navsim=1&waypoint=52.5100,13.3800,Origin&waypoint=52.5100,13.3845,Midstop&waypoint=52.5100,13.3890,Goal";
  await page.goto(multiStopUrl);

  await expect(page.getByText(/Origin → Midstop/)).toBeVisible();
  await expect(page.getByText(/Midstop → Goal/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Details" })).toBeVisible();

  await page.getByRole("button", { name: "Start" }).click();

  await expect(page.getByTestId("ground-nav-chrome")).toBeVisible();
  // Speed up simulation so both legs finish within a few seconds.
  await page.getByRole("button", { name: "4×" }).click();

  // First leg announces the intermediate stop in both banner and voice.
  await expect(page.getByTestId("ground-nav-banner")).toContainText("Arrive at stop 1");
  await expect
    .poll(() =>
      page.evaluate(() =>
        ((window as unknown as { __spokenCues?: string[] }).__spokenCues ?? []).some((text) =>
          text.includes("Arrive at stop 1"),
        ),
      ),
    )
    .toBe(true);

  // Passing the intermediate stop advances to leg 2 (final arrival) without ending early.
  await expect(page.getByTestId("ground-nav-banner")).toContainText("You have arrived", {
    timeout: 20_000,
  });

  // Reaching the final destination shows the arrival card.
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible({ timeout: 20_000 });
});

test.describe("phone journeys", () => {
  test.use({
    viewport: { width: 412, height: 839 },
    hasTouch: true,
    permissions: ["geolocation"],
    geolocation: { latitude: 52.51, longitude: 13.38, accuracy: 3 },
  });

  for (const mode of ["walking", "cycling", "driving"]) {
    test(`${mode} guidance reaches the destination`, async ({ page, context }) => {
      const request = page.waitForRequest("**/routing/directions?**");
      await page.goto(DIRECTIONS_URL.replace("driving", mode));
      expect(new URL((await request).url()).searchParams.get("mode")).toBe(mode);
      await page.getByRole("button", { name: "Start", exact: true }).last().tap();
      await expect(page.getByTestId("ground-nav-chrome")).toBeVisible();
      await context.setGeolocation({ latitude: 52.53, longitude: 13.43, accuracy: 3 });
      await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
    });
  }

  test("transit with a walking transfer", async ({ page, context }) => {
    const now = Date.now();
    const time = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
    const from = { name: "Harbour", lat: 52.51, lng: 13.38 };
    const west = { name: "Market West", lat: 52.52, lng: 13.4 };
    const east = { name: "Market East", stopId: "fixture:east", lat: 52.52, lng: 13.403 };
    const to = { name: "Museum", lat: 52.53, lng: 13.43 };
    const leg = (a: typeof from, b: typeof from, start: number, end: number, line?: string) => ({
      from: a,
      to: b,
      startTime: time(start),
      endTime: time(end),
      mode: line ? "bus" : "walking",
      ...(line ? { route: { shortName: line }, headsign: b.name } : { distanceMeters: 200 }),
      geometry: {
        type: "LineString",
        coordinates: [
          [a.lng, a.lat],
          [b.lng, b.lat],
        ],
      },
    });
    const itinerary = {
      startTime: time(3),
      endTime: time(27),
      duration: 1440,
      transfers: 1,
      walkDistance: 200,
      legs: [leg(from, west, 3, 11, "B12"), leg(west, east, 11, 14), leg(east, to, 19, 27, "B24")],
    };
    await page.route("**/transit/stops/fixture%3Aeast/area?**", (route) =>
      route.fulfill({ json: { data: null } }),
    );
    await page.route("**/transit/stops/fixture%3Aeast/departures?**", (route) =>
      route.fulfill({ json: { data: [], attributions: [] } }),
    );
    await page.route("**/transit/plan?**", (route) =>
      route.fulfill({
        json: {
          data: { from, to, itineraries: [itinerary] },
          attributions: [],
          freshness: {
            fetchedAt: time(0),
            hasRealtimeData: false,
            isStale: false,
            dataAsOf: time(-45),
          },
        },
      }),
    );
    await page.goto(DIRECTIONS_URL.replace("driving", "transit"));
    await expect(page.getByText("Timetable data from 45 minutes ago")).toBeInViewport();
    await expect(page.getByText(/1 transfer, 200 m walk/)).toBeInViewport();
    await page.getByRole("button", { name: "Start", exact: true }).last().tap();
    const board = page.getByRole("button", { name: "I'm on board" });
    const alight = page.getByRole("button", { name: "I've got off" });
    await expect(page.getByRole("heading", { name: "Board B12 to Market West" })).toBeVisible();
    await board.tap();
    await context.setGeolocation({ latitude: west.lat, longitude: west.lng, accuracy: 3 });
    await alight.tap();
    await expect(page.getByRole("heading", { name: "Walk to Market East" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Your selected connection" })).toContainText(
      "B24",
    );
    await context.setGeolocation({ latitude: east.lat, longitude: east.lng, accuracy: 3 });
    await board.tap();
    await context.setGeolocation({ latitude: to.lat, longitude: to.lng, accuracy: 3 });
    await alight.tap();
    await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
  });
});
