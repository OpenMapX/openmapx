import { expect, it, vi } from "vitest";

vi.mock("next-intl/server", async () => ({
  ...(await (await import("@/test/intl")).mockNextIntlServerWithCatalog()),
  getLocale: async () => "en",
}));

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-nonce": "bm9uY2U=" }) }));

const { GET } = await import("./route");

/** Loads the page as the service worker answers with it and runs its script. */
async function open(keptApp?: Response) {
  const response = await GET();
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  const reload = vi.fn();
  const match = vi.fn(async () => keptApp);
  const script = page.querySelector("script");
  new Function("document", "location", "caches", script?.textContent ?? "")(
    page,
    { reload },
    { match },
  );
  await match.mock.results[0]?.value;
  const shown = [...page.querySelectorAll<HTMLElement>("main p, main a")]
    .filter((part) => !part.hidden)
    .map((part) => part.textContent);
  return { response, page, script, reload, shown };
}

it("retries the whole address that was asked for without starting the app", async () => {
  const { response, page, script, reload, shown } = await open();

  expect(response.headers.get("Content-Type")).toContain("text/html");
  expect(page.documentElement.lang).toBe("en");
  // The service worker answers any address with it, so nothing may start the app.
  expect(page.querySelectorAll("script[src], link")).toHaveLength(0);
  // The phone shell recognises the page by this marker.
  const main = page.querySelector("main[data-openmapx-offline]");
  expect(main?.querySelector("h1")?.textContent).toBe("You're offline");
  expect(shown).toEqual([
    expect.stringContaining("OpenMapX needs a connection to open."),
    "Try again",
  ]);

  // The link alone would drop a fragment such as `#token=…`.
  expect(script?.getAttribute("nonce")).toBe("bm9uY2U=");
  const click = new MouseEvent("click", { cancelable: true });
  main?.querySelector('a[href=""]')?.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
});

it("leads to the map in a browser that keeps a copy of the app", async () => {
  const { page, shown } = await open(new Response());

  expect(shown).toEqual([
    expect.stringContaining("This page needs a connection."),
    "Open the map",
    "Try again",
  ]);
  expect(page.querySelector("main a")?.getAttribute("href")).toBe("/");
});
