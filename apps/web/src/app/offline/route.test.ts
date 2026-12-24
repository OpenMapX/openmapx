import { expect, it, vi } from "vitest";

vi.mock("next-intl/server", async () => ({
  ...(await (await import("@/test/intl")).mockNextIntlServerWithCatalog()),
  getLocale: async () => "en",
}));

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-nonce": "bm9uY2U=" }) }));

const { GET } = await import("./route");

it("retries the whole address that was asked for without starting the app", async () => {
  const response = await GET();
  const page = new DOMParser().parseFromString(await response.text(), "text/html");

  expect(response.headers.get("Content-Type")).toContain("text/html");
  expect(page.documentElement.lang).toBe("en");
  // The service worker answers any address with it, so nothing may start the app.
  expect(page.querySelectorAll("script[src], link")).toHaveLength(0);
  // The phone shell recognises the page by this marker.
  const main = page.querySelector("main[data-openmapx-offline]");
  expect(main?.querySelector("h1")?.textContent).toBe("You're offline");
  expect(main?.querySelector("a")?.textContent).toBe("Try again");
  expect(main?.querySelector("a")?.getAttribute("href")).toBe("");

  // The link alone would drop a fragment such as `#token=…`.
  const script = page.querySelector("script");
  expect(script?.getAttribute("nonce")).toBe("bm9uY2U=");
  const reload = vi.fn();
  new Function("document", "location", script?.textContent ?? "")(page, { reload });
  const click = new MouseEvent("click", { cancelable: true });
  main?.querySelector("a")?.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
});
