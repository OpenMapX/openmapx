import { numberAt, useMapStore, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { type ComponentType, lazy } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MapControlButton } from "@/integration-api/components/MapControlButton";
import { announceAlign, clearAlignAnnouncement } from "@/lib/alignAnnouncement";
import { MAP_FOOTER_OBSTRUCTION_ID, publishMapFooterBox } from "@/lib/mapFooterCenter";
import { publishMapObstruction } from "@/lib/mapObstructions";
import { publishMobilePanelHeight } from "@/lib/mobilePanelHeight";
import type { StreetGridAlignment } from "@/lib/streetGrid";
import { act, createFakeMap, fireEvent, render, resolvedStyle, screen, waitFor } from "@/test";

type AlignStatus = StreetGridAlignment["status"];

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({
    getAll: () => [],
    getWithMapControl: () => [],
  }),
}));
// The real host runs, finding no integration control, unless a test hands in
// a fixture control to mount in its place.
const fixture = vi.hoisted(() => ({
  Control: null as import("react").ComponentType | null,
}));
vi.mock("./MapControlHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MapControlHost")>();
  const { Suspense } = await import("react");
  return {
    MapControlHost: () => {
      const Control = fixture.Control;
      if (!Control) return <actual.MapControlHost />;
      return (
        <Suspense fallback={null}>
          <Control />
        </Suspense>
      );
    },
  };
});
vi.mock("@/lib/navigation/trip/useNavigationMutations", () => ({
  useNavigationMutations: () => ({ toggleVoice: vi.fn() }),
}));
vi.mock("@/components/command-palette/useMyLocation", () => ({ useMyLocation: () => vi.fn() }));
vi.mock("./Pegman", () => ({ Pegman: () => <button type="button" aria-label="Pegman" /> }));
// The real alignment hook runs here, with only the grid computation stubbed:
// the path from a click to the words on screen now crosses two modules, and a
// mocked hook would assert nothing about it.
const mapRef = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ zoomIn: vi.fn(), zoomOut: vi.fn(), resetBearing: vi.fn() }),
  useMapOptional: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));

const follow = vi.hoisted(() => ({
  track: null as import("@/lib/sheetFollow").SheetFollowTrack | null,
}));
vi.mock("@/lib/sheetFollow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sheetFollow")>()),
  useSheetFollowTrack: () => follow.track,
}));

const compute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/streetGrid", async () => ({
  ...(await vi.importActual<typeof import("@/lib/streetGrid")>("@/lib/streetGrid")),
  computeStreetGridAlignment: () => compute(),
}));

import { ALIGN_MIN_ZOOM } from "@/lib/streetGrid";
import { MapControls } from "./MapControls";

mapRef.current = createFakeMap({ zoom: ALIGN_MIN_ZOOM }).map;

const ALIGN_LABEL = "map.alignToStreetsAriaLabel";
let fakeTimersActive = false;

function renderControls(status: AlignStatus = "ok") {
  const result: StreetGridAlignment = status === "ok" ? { status, bearing: 30 } : { status };
  compute.mockReturnValue(result);
  useMapStore.setState({ zoom: ALIGN_MIN_ZOOM });
  const view = render(<MapControls />);
  act(() => vi.advanceTimersByTime(0));
  return view;
}

describe("MapControls align to streets", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeTimersActive = true;
  });
  afterEach(() => {
    if (fakeTimersActive) act(() => vi.advanceTimersByTime(0));
    vi.useRealTimers();
    fixture.Control = null;
    publishMapObstruction("controls-test-filter", "top", null);
    useNavigationStore.setState({ status: "idle", kind: "ground", cameraMode: "follow" });
    compute.mockReset();
    clearAlignAnnouncement();
    useMapStore.setState({ zoom: 2, bearing: 0 });
  });

  it("renders the button while available and hides it otherwise", () => {
    const { rerender } = renderControls();
    expect(screen.getByLabelText(ALIGN_LABEL)).toBeTruthy();
    act(() => useMapStore.setState({ zoom: 10 }));
    rerender(<MapControls />);
    expect(screen.queryByLabelText(ALIGN_LABEL)).toBeNull();
  });

  it("hides the button when a settled view has no grid", () => {
    renderControls("no-grid");
    expect(screen.queryByLabelText(ALIGN_LABEL)).toBeNull();
  });

  it("explains when the grid disappears between detection and click", () => {
    renderControls();
    compute.mockReturnValue({ status: "no-grid" });
    act(() => {
      fireEvent.click(screen.getByLabelText(ALIGN_LABEL));
    });
    expect(compute).toHaveBeenCalledTimes(2); // background probe, then the explicit click
    expect(screen.getByRole("status").textContent).toBe("map.alignNoGrid");
    // The polite live region owns the announcement; the toast must not repeat it
    // through its default alert role.
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("announces again when the same outcome repeats", () => {
    renderControls();
    compute.mockReturnValue({ status: "no-grid" });
    const region = screen.getByRole("status");

    act(() => {
      fireEvent.click(screen.getByLabelText(ALIGN_LABEL));
    });
    const first = region.firstElementChild;

    act(() => {
      fireEvent.click(screen.getByLabelText(ALIGN_LABEL));
    });
    const second = region.firstElementChild;

    // Same words, replaced node: an unchanged text node is announced once and
    // then never again, however often the user asks.
    expect(second).not.toBe(first);
    expect(second?.textContent).toBe("map.alignNoGrid");
  });

  it.each([
    ["zoomed-out", "map.alignZoomIn"],
    ["aligned", "map.alignAlready"],
  ] as const)("announces a distinct message for %s", (status, message) => {
    renderControls(status === "aligned" ? "aligned" : "ok");
    compute.mockReturnValue({ status });
    act(() => {
      fireEvent.click(screen.getByLabelText(ALIGN_LABEL));
    });
    expect(screen.getByRole("status").textContent).toBe(message);
  });

  it("stays silent when the rotation happens", () => {
    renderControls();
    act(() => {
      fireEvent.click(screen.getByLabelText(ALIGN_LABEL));
    });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("surfaces an outcome announced from elsewhere, such as the command palette", () => {
    renderControls();
    act(() => announceAlign("map.alignNoGrid"));
    expect(screen.getByRole("status").textContent).toBe("map.alignNoGrid");
    expect(screen.getAllByText("map.alignNoGrid").length).toBeGreaterThan(0);
  });

  it("does not replay an outcome from before it was mounted", () => {
    const view = renderControls();
    compute.mockReturnValue({ status: "no-grid" });
    act(() => {
      fireEvent.click(screen.getByLabelText(ALIGN_LABEL));
    });
    expect(screen.getByRole("status").textContent).toBe("map.alignNoGrid");

    // Leaving the map page and coming back must not re-announce a refusal about
    // a map interaction that is long gone.
    view.unmount();
    renderControls();
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryAllByText("map.alignNoGrid")).toHaveLength(0);
  });

  it("leans its icon as the streets on screen do, following the live map bearing", () => {
    renderControls();
    const tilt = () =>
      screen.getByLabelText(ALIGN_LABEL).querySelector("g")?.getAttribute("transform");
    expect(tilt()).toBe("rotate(30 12 12)");
    act(() => useMapStore.setState({ bearing: 20 }));
    expect(tilt()).toBe("rotate(10 12 12)");
    expect(screen.getByLabelText("map.resetBearingAriaLabel")).toBeInTheDocument();
  });

  it("keeps conditional actions mounted while switching between a measured grid and column", async () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    let safeBottom = 0;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const height = this.matches("[data-map-safe-area-probe]")
          ? safeBottom
          : this.matches("button, [role='button']")
            ? 44
            : 0;
        return DOMRect.fromRect({ width: 44, height });
      });
    try {
      fixture.Control = () => (
        <MapControlButton label="Fixture" onClick={() => {}}>
          <span>i</span>
        </MapControlButton>
      );
      act(() => {
        publishMapObstruction("controls-test-filter", "top", 400);
        useMapStore.setState({ bearing: 45 });
      });
      const view = renderControls();
      vi.useRealTimers();
      fakeTimersActive = false;

      expect(screen.getByRole("button", { name: "Fixture" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Pegman" })).toBeTruthy();
      expect(screen.getByLabelText(ALIGN_LABEL)).toBeTruthy();
      expect(screen.getByLabelText("map.resetBearingAriaLabel")).toBeTruthy();
      expect(screen.getByLabelText("map.zoomInAriaLabel")).toBeTruthy();
      expect(screen.getByLabelText("map.zoomOutAriaLabel")).toBeTruthy();
      await waitFor(() => {
        expect(
          document
            .querySelector("[data-map-controls-columns]")
            ?.getAttribute("data-map-controls-columns"),
        ).toBe("2");
      });

      act(() => {
        fixture.Control = null;
        useMapStore.setState({ bearing: 0 });
      });
      // The control fixture is intentionally nonreactive; rerender for the changed integration set.
      view.rerender(<MapControls />);
      await waitFor(() => {
        expect(
          document
            .querySelector("[data-map-controls-columns]")
            ?.getAttribute("data-map-controls-columns"),
        ).toBe("1");
      });
      expect(screen.getByRole("button", { name: "Pegman" })).toBeTruthy();
      expect(screen.getByLabelText(ALIGN_LABEL)).toBeTruthy();

      // The shorter column only crosses the filter when CSS adds safe-area space.
      act(() => publishMapObstruction("controls-test-filter", "top", 460));
      expect(
        document
          .querySelector("[data-map-controls-columns]")
          ?.getAttribute("data-map-controls-columns"),
      ).toBe("1");
      safeBottom = 44;
      act(() => window.dispatchEvent(new Event("resize")));
      await waitFor(() => {
        expect(
          document
            .querySelector("[data-map-controls-columns]")
            ?.getAttribute("data-map-controls-columns"),
        ).toBe("2");
      });

      act(() => useNavigationStore.setState({ status: "navigating", cameraMode: "overview" }));
      expect(screen.getByRole("button", { name: "navigation.muteVoice" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "navigation.recenter" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Pegman" })).toBeNull();
      expect(screen.getByLabelText("map.zoomInAriaLabel")).toBeTruthy();
    } finally {
      rect.mockRestore();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });
});

describe("MapControls sheet following", () => {
  it("moves with the sheet's published height instead of easing after it", () => {
    compute.mockReturnValue({ status: "ok", bearing: 30 });
    render(<MapControls />);
    const stack = document.querySelector<HTMLElement>("[data-map-controls-columns]");
    expect(stack).not.toBeNull();
    // No transition of any property: every computed duration is zero.
    const durations = getComputedStyle(stack as HTMLElement).transitionDuration.split(", ");
    expect(durations.every((duration) => parseFloat(duration) === 0)).toBe(true);
  });

  it("rides a driving sheet's top edge on the compositor, 12px above it", () => {
    follow.track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      render(<MapControls />);
      const style = getComputedStyle(
        document.querySelector<HTMLElement>("[data-map-controls-columns]") as HTMLElement,
      );
      expect(style.bottom).toBe(resolvedStyle("bottom", "calc(12px + var(--omx-safe-bottom))"));
      expect(style.animationName).toBe("omx-sheet-follow");
      expect(style.getPropertyValue("animation-range")).toBe("4px 444px");
    } finally {
      follow.track = null;
    }
  });

  it("stops the two-column grid below top chrome while riding a driving sheet", () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
    follow.track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return this.matches("button, [role='button']")
          ? new DOMRect(0, 0, 36, 60)
          : new DOMRect(0, 0, 0, 0);
      });
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      act(() => publishMapObstruction("controls-test-filter", "top", 100));
      render(<MapControls />);
      const stack = document.querySelector<HTMLElement>(
        "[data-map-controls-columns]",
      ) as HTMLElement;
      // A 400px viewport cannot fit the column above a 48px base, so it pairs up.
      expect(stack.dataset.mapControlsColumns).toBe("2");
      const rows = Math.ceil(stack.querySelectorAll("button, [role='button']").length / 2);
      const grid = rows * 60 + (rows - 1) * 8;
      const style = getComputedStyle(stack);
      const range = style.getPropertyValue("animation-range").split(" ").map(parseFloat);
      const [start, end] = [numberAt(range, 0), numberAt(range, 1)];
      // It rises from 12px to the grid's ceiling, 400 - (100 + 12) - grid.
      expect(style.bottom).toBe(resolvedStyle("bottom", "calc(12px + var(--omx-safe-bottom))"));
      expect(end - start).toBe(400 - 112 - grid - 12);
    } finally {
      rect.mockRestore();
      follow.track = null;
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });
});

describe("MapControls and the map credits on a phone", () => {
  function stackStyle() {
    return getComputedStyle(
      document.querySelector<HTMLElement>("[data-map-controls-columns]") as HTMLElement,
    );
  }

  it("stands on the credits while they ride the sheet's top edge", () => {
    follow.track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };
    act(() => publishMapFooterBox({ docked: false, height: 34 }));
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      render(<MapControls />);
      expect(stackStyle().bottom).toBe(
        resolvedStyle("bottom", "calc(46px + var(--omx-safe-bottom))"),
      );
    } finally {
      follow.track = null;
      act(() => publishMapFooterBox({ docked: false, height: 0 }));
    }
  });

  it("stands on the sheet once the credits dock inside it", () => {
    follow.track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };
    act(() => publishMapFooterBox({ docked: true, height: 34 }));
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      render(<MapControls />);
      expect(stackStyle().bottom).toBe(
        resolvedStyle("bottom", "calc(12px + var(--omx-safe-bottom))"),
      );
    } finally {
      follow.track = null;
      act(() => publishMapFooterBox({ docked: false, height: 0 }));
    }
  });

  it("clears the credits above the sheet without scroll-driven following", () => {
    act(() => {
      publishMobilePanelHeight("controls-test-sheet", 240);
      publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 274);
    });
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      render(<MapControls />);
      expect(stackStyle().bottom).toBe(
        resolvedStyle("bottom", "calc(286px + var(--omx-safe-bottom))"),
      );
    } finally {
      act(() => {
        publishMobilePanelHeight("controls-test-sheet", null);
        publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", null);
      });
    }
  });
});

describe("MapControls zoom buttons on touch screens", () => {
  // jsdom doesn't evaluate media queries, so these read the emitted rule and
  // stand in for the browser's computed style.
  function coarsePointerHidesZoom(): boolean {
    const group = document.querySelector("[data-map-zoom-group]");
    const classes = Array.from(group?.classList ?? []).filter((c) => c.startsWith("css-"));
    const css = Array.from(document.querySelectorAll("style"))
      .map((style) => style.textContent ?? "")
      .join("");
    return classes.some((c) =>
      new RegExp(`@media \\(pointer: coarse\\)\\s*\\{\\s*\\.${c}\\s*\\{\\s*display:\\s*none`).test(
        css,
      ),
    );
  }

  afterEach(() => {
    useSettingsStore.setState({ touchZoomButtons: false });
    publishMapObstruction("controls-test-filter", "top", null);
    vi.restoreAllMocks();
  });

  it("hides the zoom pair on touch screens unless the user turns it on", () => {
    compute.mockReturnValue({ status: "ok", bearing: 30 });
    render(<MapControls />);
    // Still in the DOM: with a mouse, or a keyboard, the pair stays usable.
    expect(screen.getByLabelText("map.zoomInAriaLabel")).toBeTruthy();
    expect(coarsePointerHidesZoom()).toBe(true);

    act(() => useSettingsStore.getState().setTouchZoomButtons(true));
    expect(coarsePointerHidesZoom()).toBe(false);
  });

  it("leaves a hidden zoom pair out of the stack height", async () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = this.matches("button, [role='button']") ? 44 : 0;
      return DOMRect.fromRect({ width: 44, height });
    });
    const columns = () =>
      document
        .querySelector("[data-map-controls-columns]")
        ?.getAttribute("data-map-controls-columns");
    // An inline style stands in for the coarse-pointer rule jsdom can't match.
    const setZoomDisplay = (display: string) => {
      const group = document.querySelector<HTMLElement>("[data-map-zoom-group]");
      if (group) group.style.display = display;
      act(() => window.dispatchEvent(new Event("resize")));
    };
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      useMapStore.setState({ zoom: ALIGN_MIN_ZOOM });
      // Location, Pegman and align fit under a 520px filter bar in one column;
      // with the zoom pair as well they need two.
      act(() => publishMapObstruction("controls-test-filter", "top", 520));
      render(<MapControls />);
      await waitFor(() => expect(columns()).toBe("2"));

      setZoomDisplay("none");
      await waitFor(() => expect(columns()).toBe("1"));

      setZoomDisplay("");
      await waitFor(() => expect(columns()).toBe("2"));
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });
});

describe("MapControls integration controls", () => {
  const columns = () =>
    document
      .querySelector("[data-map-controls-columns]")
      ?.getAttribute("data-map-controls-columns");

  /** The stack's direct children, each named by its first button or marker. */
  function stackChildren(): (string | null)[] {
    const stack = document.querySelector("[data-map-controls-columns]");
    return Array.from(stack?.children ?? []).map((child) => {
      if (child.hasAttribute("data-map-safe-area-probe")) return "probe";
      if (child.hasAttribute("data-map-zoom-group")) return "zoom";
      const button = child.matches("button") ? child : child.querySelector("button");
      return button?.getAttribute("aria-label") ?? null;
    });
  }

  afterEach(() => {
    fixture.Control = null;
    publishMapObstruction("controls-test-filter", "top", null);
    useNavigationStore.setState({ status: "idle", kind: "ground", cameraMode: "follow" });
    useMapStore.setState({ zoom: 2, bearing: 0 });
    vi.restoreAllMocks();
  });

  it("adds nothing to the stack while no integration declares a control", async () => {
    compute.mockReturnValue({ status: "ok", bearing: 30 });
    useMapStore.setState({ zoom: ALIGN_MIN_ZOOM });
    render(<MapControls />);
    await waitFor(() => expect(screen.getByLabelText(ALIGN_LABEL)).toBeTruthy());
    expect(stackChildren()).toEqual([
      "probe",
      "map.goToMyLocationAriaLabel",
      "zoom",
      "Pegman",
      ALIGN_LABEL,
    ]);
  });

  it("re-measures the stack once a late control appears between voice and my location", async () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const height = this.matches("button, [role='button']") ? 44 : 0;
      return DOMRect.fromRect({ width: 44, height });
    });
    const load = Promise.withResolvers<{ default: ComponentType }>();
    fixture.Control = lazy(() => load.promise);
    try {
      compute.mockReturnValue({ status: "ok", bearing: 30 });
      useMapStore.setState({ zoom: ALIGN_MIN_ZOOM });
      // Five 44px actions fit one column under a 470px filter bar; six need two.
      act(() => publishMapObstruction("controls-test-filter", "top", 470));
      render(<MapControls />);
      await waitFor(() => expect(screen.getByLabelText(ALIGN_LABEL)).toBeTruthy());
      await waitFor(() => expect(columns()).toBe("1"));

      await act(async () => {
        load.resolve({
          default: () => (
            <MapControlButton label="Fixture" onClick={() => {}}>
              <span>i</span>
            </MapControlButton>
          ),
        });
      });
      expect(screen.getByRole("button", { name: "Fixture" })).toBeTruthy();
      await waitFor(() => expect(columns()).toBe("2"));
      expect(stackChildren().slice(0, 3)).toEqual([
        "probe",
        "Fixture",
        "map.goToMyLocationAriaLabel",
      ]);

      act(() => useNavigationStore.setState({ status: "navigating", kind: "ground" }));
      expect(stackChildren().slice(0, 3)).toEqual(["probe", "navigation.muteVoice", "Fixture"]);
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });
});
