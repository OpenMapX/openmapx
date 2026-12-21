import { expect, test } from "./support";

// Exercise the production renderer and its actual font and map geometry.
// The injected transport stands in for Android's origin-bound message port.
test("car preview requires a measured credit and clears on unsupported replacement", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.addInitScript(() => {
    window.OpenMapXCar = {
      onmessage: null,
      postMessage(json: string) {
        const msg = JSON.parse(json);
        if (msg.type === "car-ready" && msg.previewCredits) {
          const edges = { left: 24, right: 24, top: 24, bottom: 24 };
          for (const data of [
            { type: "car-hello", locale: "en", units: "metric", dark: false },
            {
              type: "car-viewport",
              width: 1024,
              height: 600,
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
  const send = (probeId: number, sourceId: string) =>
    page.evaluate(
      ({ probeId, sourceId }) => {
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
                    name: "Test route",
                    url: "https://source.example/",
                    licensing: {
                      version: 1 as const,
                      bindings: [
                        {
                          scope: "data" as const,
                          subject: "Routes",
                          license: { kind: "spdx" as const, expression: "CC0-1.0" },
                        },
                      ],
                    },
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
      { probeId, sourceId },
    );
  const status = page.locator("html");
  await send(1, "demo");
  await expect(status).toHaveAttribute("data-credit-status", '["1",1,true]');
  await expect(band).toContainText("Test route (https://source.example/)");
  await expect(band).toContainText("https://www.openstreetmap.org/copyright");
  await expect(band).not.toContainText("BSD-3-Clause");
  await expect(band.locator("a")).toHaveCount(0);
  expect(
    await band.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.left >= 24 &&
        rect.right <= innerWidth - 24 &&
        rect.bottom <= innerHeight - 24 &&
        el.scrollHeight <= el.clientHeight
      );
    }),
  ).toBe(true);
  await send(2, "maptiler");
  await expect(status).toHaveAttribute("data-credit-status", '["2",2,false]');
  await expect(band).toContainText("OpenStreetMap");
  await expect(band).not.toContainText("Test route");
  await send(3, "demo");
  await expect(status).toHaveAttribute("data-credit-status", '["3",3,true]');
  await expect(band).toContainText("Test route");
});
