import type { StreetLevelCapabilities, StreetLevelImage } from "@openmapx/core";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { expect, it, vi } from "vitest";
import { render, screen } from "@/test";
import { StreetLevelInfoCard } from "./StreetLevelInfoCard";

const lookup = vi.hoisted(() => vi.fn<() => { data: unknown }>(() => ({ data: undefined })));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useReverseGeocoding: lookup,
}));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ flyTo: vi.fn() }) }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
it("retains image source and branding when optional capture time and reverse geocoding are unavailable", () => {
  const image: StreetLevelImage = {
    id: "one",
    providerId: "mapillary",
    lngLat: [6, 51],
    isPano: false,
    assets: { sd: "https://image.test/frame" },
    author: "Actual Photographer",
    pageUrl: "https://www.mapillary.com/app/?pKey=1",
    contributors: [
      {
        sourceId: "mapillary",
        name: "Mapillary",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "service",
              subject: "API",
              license: { kind: "unknown" },
              attribution: {
                placement: "visible",
                surfaces: ["image"],
                basis: "provider-terms",
                reviewedAt: "2026-10-14",
                evidenceUrls: ["https://www.mapillary.com/terms"],
                reason: "Linked logo",
                logo: "mapillary",
                compactText: '<a href="https://www.mapillary.com/">Mapillary</a>',
              },
            },
          ],
        },
      },
    ],
  };
  render(
    <StreetLevelInfoCard
      image={image}
      provider={{ id: "mapillary", name: "Mapillary", color: "#05cb63" } as StreetLevelCapabilities}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByRole("img", { name: "Mapillary" })).toHaveAttribute(
    "src",
    "/mapillary-logo.png",
  );
  expect(document.querySelector('a[href="https://www.mapillary.com/app/?pKey=1"]')).toBeVisible();
  expect(screen.getByText("Actual Photographer")).toBeVisible();
});

it("uses one details action for optional image provenance", () => {
  render(
    <StreetLevelInfoCard
      image={{
        id: "one",
        providerId: "panoramax",
        lngLat: [6, 51],
        isPano: false,
        assets: { sd: "https://image.test/frame" },
        contributors: [
          {
            sourceId: "panoramax",
            name: "Panoramax",
            licensing: licensingFromDeclaration(
              "CC BY-SA 4.0",
              "https://creativecommons.org/licenses/by-sa/4.0/",
            ),
          },
        ],
      }}
      provider={{ id: "panoramax", name: "Panoramax", color: "#000" } as StreetLevelCapabilities}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getAllByRole("button", { name: "attributions" })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "showMore" })).toBeNull();
});
it("removes the previous address and its supplier while the camera moves", () => {
  lookup.mockReturnValue({
    data: {
      address: "Markt 1",
      city: "Aachen",
      fieldContributors: { address: [{ name: "Street survey", sourceId: "street" }], city: [] },
    },
  });
  const card = (lng: number) => (
    <StreetLevelInfoCard
      image={{
        id: String(lng),
        providerId: "camera",
        lngLat: [lng, 51],
        isPano: false,
        assets: { sd: "https://image.test/frame" },
      }}
      provider={{ id: "camera", name: "Camera", color: "#000" } as StreetLevelCapabilities}
      onClose={vi.fn()}
    />
  );
  const view = render(card(6));
  expect(screen.getByText("Street survey")).toBeVisible();
  view.rerender(card(7));
  expect(screen.queryByText("Markt 1")).toBeNull();
  expect(screen.queryByText("Street survey")).toBeNull();
  lookup.mockReset();
});
