import type { Page } from "playwright/test";
import { installedUiCapabilities, installedUiPayload } from "./installed-ui-payload.mts";
import { COLORS, countPixels, expect, mapBox, test } from "./support";

type SharedRegistry = { __openmapxShared?: Record<string, object> };

/** The web app the tests below open, calling the fixture API across origins. */
const CROSS_ORIGIN = "http://127.0.0.1:4311";

async function routeInstalledUi(page: Page, origin: string, options?: { broken?: boolean }) {
  const headers = {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
  };
  await page.route("**/api/integrations", (route) =>
    route.fulfill({ json: installedUiPayload(options), headers }),
  );
  await page.route("**/api/capabilities", (route) =>
    route.fulfill({ json: installedUiCapabilities(options), headers }),
  );
}

for (const origin of [CROSS_ORIGIN, "http://127.0.0.1:4313"]) {
  test(`an installed bundle renders in the map-layer slot (${origin})`, async ({
    page,
    errors,
  }, testInfo) => {
    await routeInstalledUi(page, origin);
    const response = await page.goto(`${origin}/`);
    const policy = response?.headers()["content-security-policy"] ?? "";
    expect(policy).toContain("'strict-dynamic'");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const proof = page.getByTestId("installed-ui-proof");
    await expect(proof).toHaveAttribute("data-hooks", "ok");
    await expect(proof).toHaveAttribute("data-query", "ok");
    await expect(proof).toHaveAttribute("data-theme", /^#|^rgb|^var\(/);
    await expect(proof).toHaveAttribute(
      "data-asset",
      /^\/api\/integration-files\/proof\/a{64}\/assets\/dot\.svg$/,
    );
    await expect(proof).toHaveAttribute("data-csp-script", "0");
    const webgl2 = await page.evaluate(
      () => document.createElement("canvas").getContext("webgl2") !== null,
    );
    if (webgl2 || testInfo.project.name === "chrome") {
      await expect(proof).toHaveAttribute("data-map", "ok");
      await expect(proof).toHaveAttribute("data-layer", "ok");
    } else {
      testInfo.annotations.push({ type: "map", description: "no WebGL2 in this engine headless" });
      errors.allowed.push(/webgl/i);
    }
    const other = await proof.getAttribute("data-csp-other");
    if (other) testInfo.annotations.push({ type: "csp other", description: other });
    const lines = await proof.locator("div").allTextContents();
    testInfo.annotations.push({ type: "proof", description: lines.join("\n") });
    expect(
      await page.evaluate(
        () =>
          Object.keys((globalThis as SharedRegistry).__openmapxShared?.["@mui/material"] ?? {})
            .length,
      ),
    ).toBeGreaterThan(100);
  });
}

test("an installed layer is labelled from its own messages", async ({ page }) => {
  await routeInstalledUi(page, CROSS_ORIGIN);
  await page.goto("/");
  await expect(page.getByTestId("installed-ui-proof")).toHaveAttribute("data-layer", "ok");

  // Hovering opens the quick selector, which then covers the button itself.
  await page.getByRole("button", { name: "Open layers" }).first().hover();
  await page.getByRole("button", { name: "Open advanced layer menu" }).click();
  await expect(page.getByText("Proof layer", { exact: true })).toBeVisible();
});

test("an installed map control opens the installed panel, which closes again", async ({ page }) => {
  await routeInstalledUi(page, CROSS_ORIGIN);
  await page.goto("/");

  const control = page
    .locator("[data-map-controls-columns]")
    .getByRole("button", { name: "Open proof panel" });
  await control.click();
  const panel = page.getByTestId("installed-ui-panel");
  const heading = panel.getByRole("heading", { name: "Proof panel" });
  await expect(heading).toBeVisible();
  await expect(panel).toContainText("opened from control");

  const frame = panel.getByRole("figure");
  await expect(frame.getByRole("link", { name: "Synthetic camera frame" })).toHaveAttribute(
    "href",
    "https://www.windy.com/webcams/1179853135",
  );
  await expect
    .poll(() => frame.getByRole("img").evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  const courtesy = frame.getByRole("link", { name: "windy.com" });
  await expect(courtesy).toHaveAttribute("href", "https://www.windy.com/");
  await expect(frame.getByRole("link", { name: "add new webcam" })).toHaveAttribute(
    "href",
    "https://www.windy.com/webcams/add",
  );
  expect(
    await courtesy.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
  ).toBeGreaterThanOrEqual(16);
  await frame.getByRole("button", { name: "Credits" }).click();
  const credits = page.getByRole("dialog", { name: "Credits" });
  await expect(credits).toContainText("Windy");
  await page.keyboard.press("Escape");
  await expect(credits).toBeHidden();
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(heading).toBeHidden();
  await expect(control).toBeVisible();
});

test("a crashing installed layer does not take the map down", async ({ page, errors }) => {
  const failure = /proof-broken mapLayer failed/;
  // React reports the error its boundary caught as well, as the bare thrown
  // error. Chrome and WebKit print its message and stack; Firefox prints an
  // Error argument by its class name alone.
  const caught =
    /^console\.error: Error(?:: the broken fixture layer throws while rendering(?:\n|$)|$)/;
  errors.allowed.push(failure, caught);
  await routeInstalledUi(page, CROSS_ORIGIN, { broken: true });
  await page.goto("/");

  const count = (pattern: RegExp) =>
    errors.messages.filter((message) => pattern.test(message)).length;
  await expect.poll(() => count(failure)).toBe(1);
  await expect(page.getByTestId("installed-ui-proof")).toHaveAttribute("data-layer", "ok");
  // A patch of open water between the search bar and the dot in the middle.
  const box = await mapBox(page);
  const patch = {
    x: Math.round(box.x + box.width * 0.3),
    y: Math.round(box.y + box.height * 0.65),
    width: 40,
    height: 40,
  };
  await expect
    .poll(() => countPixels(page, patch, COLORS.lightWater), { message: "basemap water pixels" })
    .toBe(patch.width * patch.height);
  expect(count(failure)).toBe(1);
  expect(count(caught)).toBe(1);
});
