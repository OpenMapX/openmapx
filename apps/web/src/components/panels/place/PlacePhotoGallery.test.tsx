import type { PlacePhoto } from "@openmapx/core";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import en from "../../../../../../packages/i18n/locales/en.json";
import { PlacePhotoGallery } from "./PlacePhotoGallery";

const photos = vi.hoisted(() => ({ items: [] as Array<Record<string, unknown>> }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  usePlacePhotos: () => ({ data: photos.items, isLoading: false }),
}));
vi.mock("@/integration-api/components/LocationMinimap", () => ({
  LocationMinimap: ({
    onCreditsChange,
  }: {
    onCreditsChange?: (credits: Array<{ sourceId: string; name: string }>) => void;
  }) => {
    return (
      <button
        type="button"
        data-testid="capture-minimap"
        onClick={() =>
          onCreditsChange?.([{ sourceId: "supplier", name: "Installed map supplier" }])
        }
      >
        Load map
      </button>
    );
  },
}));
vi.mock("@/components/map/MapCredits", () => ({
  MapCredits: ({ attributions }: { attributions: Array<{ name: string }> }) => (
    <span data-testid="gallery-map-credits">{attributions.map((a) => a.name).join(" | ")}</span>
  ),
}));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ flyTo: vi.fn() }) }));
function open(onClose = vi.fn(), placePhotos: PlacePhoto[] = [], placeName = "Place") {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <PlacePhotoGallery
        open
        onClose={onClose}
        placePhotos={placePhotos}
        placeName={placeName}
        placeId="p1"
        lat={50}
        lng={8}
      />
    </NextIntlClientProvider>,
  );
}
function photo(name: string, license: string) {
  return {
    url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${name}.jpg`,
    source: "wikimedia-commons",
    author: `${name} artist`,
    licensing: licensingFromDeclaration(license),
    pageUrl: `https://commons.wikimedia.org/wiki/File:${name}.jpg`,
    contributors: [{ sourceId: "wikimedia-commons", name: "Captured Commons" }],
  };
}
describe("photos of the place and of its surroundings", () => {
  it("starts with the place's own photos and adds the ones from nearby under a heading", () => {
    const own = photo("Own", "CC BY 4.0");
    // The search finds the place's photo again, under another thumbnail.
    photos.items = [
      { ...photo("Around", "CC BY 4.0"), coordinates: [8, 50.001] },
      { ...own, url: `${own.url}?width=800`, coordinates: [8, 50] },
    ];
    open(undefined, [own]);

    expect(screen.getByRole("heading", { name: "Photos from nearby" })).toBeInTheDocument();
    const stage = within(screen.getByTestId("gallery-photo-stage"));
    const information = screen.getByTestId("gallery-information");
    expect(information).toHaveTextContent("Own artist");
    expect(information).toHaveTextContent("1 / 2");
    expect(information).not.toHaveTextContent("nearby");
    expect(stage.getByRole("img", { name: "Place" })).toBeInTheDocument();

    fireEvent.click(nth(screen.getAllByRole("button", { name: "Show photo 2" }), 0));
    expect(information).toHaveTextContent("Around artist");
    expect(information).toHaveTextContent("Photo from nearby, 111 m away");
    expect(stage.getByRole("img", { name: "Photo taken near Place" })).toBeInTheDocument();
  });

  it("keeps showing the same image when the place refreshes with newly signed links", () => {
    photos.items = [];
    const signed = (signature: string) => ({
      ...photo("Own", "CC BY 4.0"),
      url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/Own.jpg#omx=${signature}`,
    });
    const gallery = (signature: string) => (
      <NextIntlClientProvider locale="en" messages={en}>
        <PlacePhotoGallery
          open
          onClose={vi.fn()}
          placePhotos={[signed(signature)]}
          placeName="Place"
          placeId="p1"
          lat={50}
          lng={8}
        />
      </NextIntlClientProvider>
    );
    const { rerender } = render(gallery("first"));
    const image = () => screen.getByRole("img", { name: "Place" });
    const before = image().getAttribute("src");
    rerender(gallery("second"));
    expect(image()).toHaveAttribute("src", before);
  });

  it.each([
    ["Café Sperl", "Wien_Cafe_Sperl%2C_innen", true],
    ["Café Sperl", "Cafe_Sperlgasse", false],
    ["1460", "K%C3%B6ln_1460", false],
    ["???", "K%C3%B6ln", false],
  ])("counts for %s a Commons file %s as a photo of the place: %s", (placeName, file, ofPlace) => {
    photos.items = [{ ...photo(file, "CC BY 4.0"), coordinates: [8, 50] }];
    open(undefined, [], placeName);
    expect(screen.queryAllByRole("heading", { name: "Photos from nearby" })).toHaveLength(
      ofPlace ? 0 : 1,
    );
  });

  it("names a photo from nearby without a location, and no heading when there is none", () => {
    photos.items = [photo("Around", "CC BY 4.0")];
    const { unmount } = open();
    expect(screen.getByTestId("gallery-information")).toHaveTextContent("Photo from nearby");
    unmount();

    photos.items = [];
    open(undefined, [photo("Own", "CC BY 4.0")]);
    expect(screen.queryByRole("heading", { name: "Photos from nearby" })).toBeNull();
    expect(screen.getByTestId("gallery-information")).toHaveTextContent("1 / 1");
  });
});
describe("gallery file credits", () => {
  it("defers cached Commons images with incomplete file metadata", () => {
    photos.items = [
      {
        url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Unknown.jpg",
        source: "wikipedia",
      },
    ];
    open();
    expect(screen.queryByRole("img")).toBeNull();
  });
  it("keeps thumbnail captions out of the strip and opens an unselected file's complete credits", () => {
    photos.items = [photo("One", "CC BY 4.0"), photo("Two", "CC BY-SA 3.0")];
    open();
    const thumbnail = nth(screen.getAllByTestId("gallery-thumbnail"), 1);
    expect(within(thumbnail).queryByText(/Two artist/)).toBeNull();
    expect(within(thumbnail).queryByRole("link")).toBeNull();
    fireEvent.click(within(thumbnail).getByRole("button", { name: "Photo credits" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getAllByText(/Two artist/).length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("link", { name: "CC-BY-SA-3.0" })).toBeVisible();
    expect(screen.getByTestId("gallery-information")).toHaveTextContent("One artist");
  });
});

it("keeps capture-map credits in gallery information, outside the photo stage and minimap", () => {
  photos.items = [{ ...photo("Located", "CC BY 4.0"), coordinates: [8, 50] }];
  open();
  fireEvent.click(screen.getByTestId("capture-minimap"));
  const credits = screen.getByTestId("gallery-map-credits");
  expect(credits).toHaveTextContent("Installed map supplier");
  expect(
    within(screen.getByTestId("gallery-photo-stage")).queryByTestId("gallery-map-credits"),
  ).toBeNull();
  expect(screen.getByTestId("gallery-information").contains(credits)).toBe(true);
});

it("keeps each thumbnail credit in the same image cell, with its required notice intact", () => {
  const notice = "A mandatory custom credit that wraps over several lines on a narrow thumbnail";
  photos.items = [
    {
      ...photo("LongNotice", "CC BY 4.0"),
      attributionOverride: notice,
      licensing: {
        version: 1,
        bindings: [
          {
            scope: "imagery",
            subject: "Photo",
            license: { kind: "spdx", expression: "CC-BY-4.0" },
            attribution: {
              placement: "visible",
              surfaces: ["image"],
              basis: "provider-terms",
              reviewedAt: "2026-11-06",
              reason: "Required beside image",
              evidenceUrls: ["https://provider.example/terms"],
              compactText: notice,
            },
          },
        ],
      },
    },
    photo("Two", "CC BY-SA 4.0"),
  ];
  open();
  const creditedThumbnails = screen
    .getAllByTestId("gallery-thumbnail")
    .filter((thumbnail) => thumbnail.textContent?.includes(notice));
  expect(creditedThumbnails).toHaveLength(2);
  for (const thumbnail of creditedThumbnails) {
    const imageCell = within(thumbnail).getByTestId("thumbnail-image-cell");
    expect(imageCell.querySelector("img")).not.toBeNull();
    expect(within(imageCell).getAllByText(notice).length).toBeGreaterThan(0);
  }
});

it.each(["selected", "thumbnail"] as const)(
  "closes %s photo details with Escape while keeping the gallery open and returning focus",
  async (owner) => {
    const user = userEvent.setup();
    photos.items = [photo("One", "CC BY 4.0")];
    const onClose = vi.fn();
    open(onClose);
    const trigger = within(
      owner === "thumbnail"
        ? nth(screen.getAllByTestId("gallery-thumbnail"), 0)
        : screen.getByTestId("gallery-information"),
    ).getByRole("button", {
      name: "Photo credits",
    });
    await user.click(trigger);
    expect(screen.getByRole("dialog", { name: "Photo credits" })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Photo credits" })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  },
);

it("updates the full selected-photo caption when a clean thumbnail is selected", () => {
  photos.items = [photo("One", "CC BY 4.0"), photo("Two", "CC BY-SA 4.0")];
  open();
  fireEvent.click(nth(screen.getAllByRole("button", { name: "Show photo 2" }), 0));
  expect(screen.getByTestId("gallery-information")).toHaveTextContent("Two artist");
  expect(screen.getByTestId("gallery-information")).not.toHaveTextContent("One artist");
});

it("takes the focus, so Escape closes the gallery and not the panel behind it", async () => {
  const onPanelKeyDown = vi.fn();
  const onClose = vi.fn();
  document.addEventListener("keydown", onPanelKeyDown);
  try {
    open(onClose);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Place" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    expect(onPanelKeyDown).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", onPanelKeyDown);
  }
});
