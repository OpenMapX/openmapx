import { getVersion } from "maplibre-gl";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildClientEnv, type ClientEnv } from "@/integration-api/runtime/env";
import { MapResourceHints } from "./MapResourceHints";

const { env } = vi.hoisted(() => ({ env: { current: undefined as ClientEnv | undefined } }));
vi.mock("@/lib/serverClientEnv", () => ({ loadClientEnv: async () => env.current }));

async function hints() {
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(await MapResourceHints());
  return [...page.querySelectorAll("link")];
}

describe("MapResourceHints", () => {
  beforeEach(() => {
    env.current = buildClientEnv(undefined, {});
  });

  it("requests the style of the viewer's colour scheme only", async () => {
    const styles = (await hints()).filter((link) =>
      link.getAttribute("href")?.includes("/styles/"),
    );

    expect(styles.map((link) => [link.getAttribute("href"), link.media])).toEqual([
      ["/styles/openmapx-streets.json", "(prefers-color-scheme: light)"],
      ["/styles/openmapx-dark.json", "(prefers-color-scheme: dark)"],
    ]);
    // Anything else would not match the request `fetch` makes, and load it twice.
    for (const link of styles) {
      expect([link.rel, link.getAttribute("as"), link.crossOrigin]).toEqual([
        "preload",
        "fetch",
        "anonymous",
      ]);
    }
  });

  it("requests the worker of the bundled MapLibre version", async () => {
    expect((await hints()).map((link) => link.getAttribute("href"))).toContain(
      `/runtime/maplibre-gl/${getVersion()}/maplibre-gl-worker.mjs`,
    );
  });

  it("connects to the hosted basemap only where the map uses it", async () => {
    const connections = async () =>
      (await hints())
        .filter((link) => link.rel === "preconnect")
        .map((link) => link.getAttribute("href"));

    expect(await connections()).toEqual([]);

    env.current = {
      ...buildClientEnv(undefined, {}),
      basemapProvider: "openfreemap",
      tilesUrl: "",
    };
    expect(await connections()).toEqual(["https://tiles.openfreemap.org"]);
  });
});
