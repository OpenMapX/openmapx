import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import type { AttributionLogoRef, VisibleAttribution } from "@openmapx/core/attribution";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AttributionLogos, AttributionNotices } from "./AttributionNotices";

const D1 = "d".repeat(64);

function acme(logoAsset: string, options: { enabled?: boolean } = {}): IntegrationMetadata {
  return {
    id: "acme",
    name: "Acme",
    domains: ["map-overlay"],
    isBuiltIn: false,
    enabled: options.enabled ?? true,
    files: { digest: D1, messageLocales: [] },
    dataSources: [
      {
        sourceId: "acme-src",
        name: "Acme",
        url: "https://acme.example/",
        providerCountry: "DE",
        providerPrivacyUrl: "https://acme.example/privacy",
        logoAsset,
        licensing: { version: 1, bindings: [] },
      },
    ],
  };
}

function renderLogos(integrations: IntegrationMetadata[], logos: AttributionLogoRef[]) {
  return render(
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry(integrations)}>
      <AttributionLogos logos={logos} />
    </IntegrationRegistryContext.Provider>,
  );
}

describe("installed source logos", () => {
  it("renders an installed source's logo from its integration files and nothing for a source without one", () => {
    const { container } = renderLogos(
      [acme("assets/logo.svg")],
      ["source:acme-src", "source:other"],
    );
    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute("src")).toBe(
      `/api/integration-files/acme/${D1}/assets/logo.svg`,
    );
    expect(images[0]?.getAttribute("alt")).toBe("Acme");
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://acme.example/");
  });

  it.each([
    "dist/web/x.svg",
    "assets/../x.svg",
    "assets/logo.SVG",
    "assets//logo.svg",
    "assets/./logo.svg",
    `assets/${"a".repeat(260)}.svg`,
  ])("ignores a logo path outside assets: %s", (logoAsset) => {
    const { container } = renderLogos([acme(logoAsset)], ["source:acme-src"]);
    expect(container.querySelector("img")).toBeNull();
  });

  it("ignores a disabled integration's logo", () => {
    const { container } = renderLogos(
      [acme("assets/logo.svg", { enabled: false })],
      ["source:acme-src"],
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it("takes a source's logo only from the first integration that declares the source", () => {
    const first: IntegrationMetadata = {
      ...acme("assets/logo.svg"),
      id: "first",
      isBuiltIn: true,
      dataSources: acme("assets/logo.svg").dataSources?.map(
        ({ logoAsset: _logo, ...source }) => source,
      ),
    };
    const later = { ...acme("assets/logo.svg"), id: "later" };
    expect(
      renderLogos([first, later], ["source:acme-src"]).container.querySelector("img"),
    ).toBeNull();
    expect(
      renderLogos([later, first], ["source:acme-src"])
        .container.querySelector("img")
        ?.getAttribute("src"),
    ).toBe(`/api/integration-files/later/${D1}/assets/logo.svg`);
  });

  it("still renders the host's own logos", () => {
    const { container } = renderLogos([], ["maptiler"]);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/attribution/maptiler.svg");
  });
});

it("does not accumulate duplicate notices when an earlier credit is added and removed", () => {
  const maptiler: VisibleAttribution = {
    html: '<a href="https://www.maptiler.com/copyright/">MapTiler</a>',
    logos: [],
  };
  const osm: VisibleAttribution = { html: "© OpenStreetMap contributors", logos: [] };
  const terrain: VisibleAttribution = { html: "© Terrain supplier", logos: [] };
  const { rerender, container } = render(
    <AttributionNotices notices={[osm, maptiler, maptiler]} />,
  );
  expect(screen.getAllByRole("link", { name: "MapTiler" })).toHaveLength(2);
  for (let i = 0; i < 4; i++) {
    rerender(<AttributionNotices notices={[osm, terrain, maptiler, maptiler]} />);
    expect(screen.getAllByRole("link", { name: "MapTiler" })).toHaveLength(2);
    expect(container.textContent).toContain("© Terrain supplier");
    rerender(<AttributionNotices notices={[osm, maptiler, maptiler]} />);
    expect(screen.getAllByRole("link", { name: "MapTiler" })).toHaveLength(2);
    expect(container.textContent).not.toContain("© Terrain supplier");
  }
  rerender(<AttributionNotices notices={[maptiler]} />);
  expect(screen.getAllByRole("link", { name: "MapTiler" })).toHaveLength(1);
  rerender(<AttributionNotices notices={[]} />);
  expect(container.textContent).toBe("");
  expect(container.querySelector("a")).toBeNull();
});
