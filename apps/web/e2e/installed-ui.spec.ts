import { installedUiPayload } from "./installed-ui-payload.mts";
import { expect, test } from "./support";

type SharedRegistry = { __openmapxShared?: Record<string, object> };

for (const origin of ["http://127.0.0.1:4311", "http://127.0.0.1:4313"]) {
  test(`an installed bundle renders in the map-layer slot (${origin})`, async ({
    page,
    errors,
  }, testInfo) => {
    await page.route("**/api/integrations", (route) =>
      route.fulfill({
        json: installedUiPayload(),
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
        },
      }),
    );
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
