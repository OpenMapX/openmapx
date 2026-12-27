import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMapObstructionInsets, publishMapObstruction } from "@/lib/mapObstructions";
import { act, fireEvent, render, screen } from "@/test";

const isMobileRef = { current: true };
const sourcesRef: { current: Array<{ id: string; categoryChipLabel: string }> } = { current: [] };
const labelsRef: { current: unknown[] | undefined } = { current: undefined };
const flyTo = vi.fn();
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ flyTo }) }));
const integrationsRef: {
  current: Array<{
    frontend: { searchCategory: { id: string; label?: string; showInChipBar?: boolean } };
  }>;
} = { current: [] };
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ getAll: () => integrationsRef.current }),
}));
vi.mock("@mui/material/useMediaQuery", () => ({ default: () => isMobileRef.current }));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useDataSources: () => ({ data: { sources: sourcesRef.current } }),
    useLabeledPlaces: () => ({ data: labelsRef.current }),
  };
});

import {
  useCategorySearchStore,
  useDataSourceStore,
  useDirectionsStore,
  useMapStore,
  usePlaceStore,
  useSearchStore,
  useSidebarStore,
} from "@openmapx/core";
import { CategoryChips } from "./CategoryChips";

// The measured registration observes its element, and jsdom ships no
// ResizeObserver — without this the hook falls back to its observer-less path
// and the tests would exercise something the browser never runs.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

/**
 * jsdom lays nothing out, so an unstubbed `getBoundingClientRect` reports an
 * all-zero box — and a zero extent is exactly how the registry spells "not on
 * screen". Every assertion here would then pass for the wrong reason, so the
 * chip row is given the box it occupies on a phone.
 */
const CHIP_ROW_BOTTOM = 56;

function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    top: 20,
    bottom: CHIP_ROW_BOTTOM,
    left: 0,
    right: 320,
    width: 320,
    height: 36,
    x: 0,
    y: 20,
    toJSON: () => ({}),
  });
}

describe("CategoryChips map obstruction", () => {
  beforeEach(() => {
    stubLayout();
    isMobileRef.current = true;
    sourcesRef.current = [];
    labelsRef.current = undefined;
    integrationsRef.current = [];
    // The store's default zoom is 2, which is below the chip row's own
    // visibility threshold.
    useMapStore.setState({ zoom: 12 });
    useDirectionsStore.setState({ isOpen: false });
    useCategorySearchStore.setState({ activeCategory: null, mode: "category" });
    useDataSourceStore.setState({ activeSource: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    publishMapObstruction("category-chips", "top", null);
  });

  it("registers the row's bottom edge on mobile and releases it on unmount", () => {
    const { unmount } = render(<CategoryChips />);
    expect(getMapObstructionInsets().top).toBe(CHIP_ROW_BOTTOM);
    unmount();
    expect(getMapObstructionInsets().top).toBe(0);
  });

  it("registers nothing on desktop, where the row floats beside the rail", () => {
    isMobileRef.current = false;
    render(<CategoryChips />);
    expect(getMapObstructionInsets().top).toBe(0);
  });

  it("registers nothing while the row is faded out at low zoom", () => {
    useMapStore.setState({ zoom: 4 });
    const { container } = render(<CategoryChips />);
    expect(container.querySelector("[inert]")).not.toBeNull();
    expect(getMapObstructionInsets().top).toBe(0);
  });

  it("registers nothing while the row is hidden behind another surface", () => {
    useDirectionsStore.setState({ isOpen: true });
    render(<CategoryChips />);
    expect(getMapObstructionInsets().top).toBe(0);
  });
});

describe("CategoryChips discovery order", () => {
  beforeEach(() => {
    isMobileRef.current = true;
    useMapStore.setState({ zoom: 12 });
    useDirectionsStore.setState({ isOpen: false });
    useCategorySearchStore.setState({ activeCategory: null, mode: "category" });
    useDataSourceStore.setState({ activeSource: null });
  });

  it("leads with Home and Work once set, and opens the place with a tap", () => {
    labelsRef.current = [
      {
        id: "w",
        label: "Work",
        name: "Office",
        address: "Charlottenstraße 1",
        lat: 52.513,
        lng: 13.392,
      },
      {
        id: "h",
        label: "home",
        name: "Home",
        address: "Kastanienallee 1",
        lat: 52.539,
        lng: 13.411,
      },
    ];
    render(<CategoryChips />);
    const chips = screen.getAllByRole("button").map((chip) => chip.textContent);
    expect(chips.slice(0, 2)).toEqual(["saved.home", "saved.work"]);

    fireEvent.click(screen.getByRole("button", { name: "saved.home" }));
    expect(usePlaceStore.getState().selectedPlace?.coordinates).toEqual([13.411, 52.539]);
    expect(flyTo).toHaveBeenCalledWith([13.411, 52.539], 15);
    act(() => {
      usePlaceStore.getState().setSelectedPlace(null);
      useSidebarStore.getState().closeAll();
    });
    labelsRef.current = undefined;
  });

  it("shows no Home or Work chip until one is set", () => {
    labelsRef.current = [];
    render(<CategoryChips />);
    expect(screen.queryByRole("button", { name: "saved.home" })).toBeNull();
  });

  it("puts everyday places before transport sources regardless of source registration order", () => {
    sourcesRef.current = [
      { id: "webcam", categoryChipLabel: "Webcams" },
      { id: "scooter-sharing", categoryChipLabel: "E-Scooters" },
      { id: "parking", categoryChipLabel: "Parking" },
      { id: "bike-sharing", categoryChipLabel: "Bike Sharing" },
      { id: "car-sharing", categoryChipLabel: "Car Sharing" },
      { id: "ev-charging", categoryChipLabel: "EV Charging" },
      { id: "fuel", categoryChipLabel: "Gas Stations" },
    ];

    render(<CategoryChips />);
    const labels = screen.getAllByRole("button").map((button) => button.textContent);
    const transport = [
      "Bike Sharing",
      "E-Scooters",
      "Car Sharing",
      "Parking",
      "EV Charging",
      "Gas Stations",
    ];
    const transportStart = labels.indexOf("Bike Sharing");
    for (const id of ["restaurants", "hotels", "transit", "activities"]) {
      const label = `category.names.${id}`;
      expect(labels.indexOf(label)).toBeGreaterThanOrEqual(0);
      expect(labels.indexOf(label)).toBeLessThan(transportStart);
    }
    expect(labels.filter((label) => transport.includes(label ?? ""))).toEqual(transport);
    expect(labels.indexOf("Webcams")).toBeGreaterThan(labels.indexOf("Gas Stations"));
  });

  it("offers only what the downloaded maps show without a connection", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    sourcesRef.current = [
      { id: "webcam", categoryChipLabel: "Webcams" },
      { id: "ev-charging", categoryChipLabel: "EV Charging" },
    ];

    render(<CategoryChips />);
    const labels = screen.getAllByRole("button").map((button) => button.textContent);
    expect(labels).toEqual(
      expect.arrayContaining([
        "category.names.restaurants",
        "category.names.ev_charging",
        "category.names.fuel",
      ]),
    );
    for (const missing of ["Webcams", "EV Charging", "category.names.gyms"])
      expect(labels).not.toContain(missing);

    fireEvent.click(screen.getByRole("button", { name: "category.names.fuel" }));
    expect(useCategorySearchStore.getState().activeCategory).toBe("fuel");
    vi.restoreAllMocks();
  });

  it("leaves out sources whose manifest keeps them out of the chip bar", () => {
    sourcesRef.current = [
      { id: "webcam", categoryChipLabel: "Webcams" },
      { id: "road-weather", categoryChipLabel: "Road weather" },
      { id: "car-sharing", categoryChipLabel: "Car Sharing" },
    ];
    integrationsRef.current = [
      { frontend: { searchCategory: { id: "webcam", label: "Webcams", showInChipBar: true } } },
      { frontend: { searchCategory: { id: "car-sharing", label: "Car Sharing" } } },
      { frontend: { searchCategory: { id: "road-weather", showInChipBar: false } } },
    ];

    render(<CategoryChips />);
    const labels = screen.getAllByRole("button").map((button) => button.textContent);
    expect(labels).toContain("Webcams");
    // A manifest that does not say keeps its chip.
    expect(labels).toContain("Car Sharing");
    expect(labels).not.toContain("Road weather");
  });

  it("skips unavailable sources and retains separate actions when a source shares a category id", () => {
    sourcesRef.current = [
      { id: "transit", categoryChipLabel: "Transit source" },
      { id: "transit", categoryChipLabel: "Transit source" },
    ];

    const { unmount } = render(<CategoryChips />);
    expect(screen.getAllByRole("button", { name: "Transit source" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Parking" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Transit source" }));
    expect(useDataSourceStore.getState().activeSource).toBe("transit");

    unmount();
    useDataSourceStore.setState({ activeSource: null });
    render(<CategoryChips />);
    fireEvent.click(screen.getByRole("button", { name: "category.names.transit" }));
    expect(useCategorySearchStore.getState().activeCategory).toBe("transit");
  });
});

describe("CategoryChips scroll arrows", () => {
  const LEFT = "search.scrollCategoriesLeft";
  const RIGHT = "search.scrollCategoriesRight";

  beforeEach(() => {
    isMobileRef.current = false;
    sourcesRef.current = [];
    useMapStore.setState({ zoom: 12 });
    useDirectionsStore.setState({ isOpen: false });
    useCategorySearchStore.setState({ activeCategory: null, mode: "category" });
    useDataSourceStore.setState({ activeSource: null });
  });

  /** jsdom lays nothing out, so the row is given a scroll extent and a scrollTo that moves it. */
  function scrollableRow(clientWidth: number, scrollWidth: number): HTMLElement {
    const row = screen.getByRole("button", { name: "category.names.restaurants" }).parentElement
      ?.parentElement as HTMLElement;
    let scrollLeft = 0;
    Object.defineProperties(row, {
      clientWidth: { configurable: true, value: clientWidth },
      scrollWidth: { configurable: true, value: scrollWidth },
      scrollLeft: { configurable: true, get: () => scrollLeft },
    });
    row.scrollTo = ((options: ScrollToOptions) => {
      scrollLeft = options.left ?? scrollLeft;
      fireEvent.scroll(row);
    }) as typeof row.scrollTo;
    fireEvent.scroll(row);
    return row;
  }

  it("offers an arrow only toward the side with more chips", () => {
    render(<CategoryChips />);
    expect(screen.queryByLabelText(LEFT)).toBeNull();
    expect(screen.queryByLabelText(RIGHT)).toBeNull();

    const row = scrollableRow(800, 1600);
    expect(screen.queryByLabelText(LEFT)).toBeNull();

    expect(screen.getByLabelText(RIGHT)).toHaveAttribute("tabindex", "-1");
    fireEvent.click(screen.getByLabelText(RIGHT));
    expect(row.scrollLeft).toBe(640);
    expect(screen.getByLabelText(LEFT)).toBeTruthy();
    expect(screen.getByLabelText(RIGHT)).toBeTruthy();
  });

  it("finishes the scroll rather than leave a sliver for another click", () => {
    render(<CategoryChips />);
    const row = scrollableRow(800, 1500);

    fireEvent.click(screen.getByLabelText(RIGHT));
    expect(row.scrollLeft).toBe(700);
    expect(screen.queryByLabelText(RIGHT)).toBeNull();

    fireEvent.click(screen.getByLabelText(LEFT));
    expect(row.scrollLeft).toBe(0);
    expect(screen.queryByLabelText(LEFT)).toBeNull();
  });

  it("does not re-render on unrelated search query, hover, data-source viewport, or same-side zoom updates", () => {
    let renders = 0;
    const view = render(
      <Profiler
        id="category-chips"
        onRender={() => {
          renders += 1;
        }}
      >
        <CategoryChips />
      </Profiler>,
    );
    renders = 0;

    act(() => {
      useSearchStore.getState().setQuery("pizza");
      useCategorySearchStore.getState().setHoveredCategoryPlaceId("osm:node/1");
      useDataSourceStore
        .getState()
        .setViewport({ south: 48, west: 11, north: 48.2, east: 11.2 }, 13);
      useMapStore.setState({ zoom: 13.5 });
    });

    expect(renders).toBe(0);
    view.unmount();
  });
});
