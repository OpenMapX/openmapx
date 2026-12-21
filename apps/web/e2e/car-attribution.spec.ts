import valhalla from "../../../integrations/routing-valhalla/manifest.json";
import { expect, test } from "./support";

// Use the shipped Valhalla terms and leave only the right half of the 800 dp
// surface for the map. A stale distribution declaration can crowd out Start.
// The injected transport stands in for Android's origin-bound message port.
test("car preview requires a measured credit and clears on unsupported replacement", async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 480 });
  await page.addInitScript(() => {
    window.OpenMapXCar = {
      onmessage: null,
      postMessage(json: string) {
        const msg = JSON.parse(json);
        if (msg.type === "car-ready" && msg.previewCredits) {
          const edges = { left: 400, right: 24, top: 72, bottom: 24 };
          for (const data of [
            { type: "car-hello", locale: "en", units: "metric", dark: false },
            {
              type: "car-viewport",
              width: 800,
              height: 480,
              stable: edges,
              visible: edges,
              dark: false,
            },
          ])
            this.onmessage?.({ data: JSON.stringify({ v: 1, ...data }) });
        }
        if (msg.type === "car-credit-status")
          document.documentElement.dataset.creditStatus = JSON.stringify([
            msg.planId,
            msg.probeId,
            msg.fits,
          ]);
      },
    };
  });
  await page.goto("/car");
  const band = page.locator('[data-car-credits][aria-hidden="false"]');
  await expect(band).toContainText("OpenStreetMap");
  const receipt = valhalla.dataSources.find((source) => source.sourceId === "valhalla");
  if (!receipt) throw new Error("Missing Valhalla data source");
  const { name, url, licensing, attribution } = receipt;
  const send = (probeId: number, sourceId: string) =>
    page.evaluate(
      ({ probeId, sourceId, source }) => {
        const planId = String(probeId);
        for (const data of [
          {
            type: "car-preview",
            planId,
            routes: [
              {
                coordinates: [
                  [13.37, 52.51],
                  [13.385, 52.52],
                  [13.392, 52.53],
                ],
                contributors: [
                  {
                    sourceId,
                    ...source,
                  },
                ],
              },
            ],
            selected: 0,
          },
          {
            type: "car-credit-probe",
            planId,
            documentGeneration: 1,
            probeId,
            selected: 0,
            viewportRevision: 1,
          },
        ])
          window.OpenMapXCar?.onmessage?.({ data: JSON.stringify({ v: 1, ...data }) });
      },
      { probeId, sourceId, source: { name, url, licensing, attributionText: attribution } },
    );
  const status = page.locator("html");
  await send(1, "valhalla");
  await expect(status).toHaveAttribute("data-credit-status", '["1",1,true]');
  await expect(band).toContainText("Valhalla (https://github.com/valhalla/valhalla)");
  await expect(band).toContainText("https://www.openstreetmap.org/copyright");
  await expect(band).not.toContainText("BSD-3-Clause");
  await expect(band).not.toContainText("COPYING");
  await expect(band.locator("a")).toHaveCount(0);
  expect(
    await band.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.left >= 400 &&
        rect.top >= 72 &&
        rect.right <= innerWidth - 24 &&
        rect.bottom <= innerHeight - 24 &&
        el.scrollHeight <= el.clientHeight
      );
    }),
  ).toBe(true);
  await send(2, "maptiler");
  await expect(status).toHaveAttribute("data-credit-status", '["2",2,false]');
  await expect(band).toContainText("OpenStreetMap");
  await expect(band).not.toContainText("Valhalla");
  await send(3, "valhalla");
  await expect(status).toHaveAttribute("data-credit-status", '["3",3,true]');
  await expect(band).toContainText("Valhalla");
});
