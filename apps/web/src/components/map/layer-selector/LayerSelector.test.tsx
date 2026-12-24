// @vitest-environment jsdom

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAYER_SELECTOR_OPEN_EVENT, SEARCH_INPUT_ID } from "@/components/command-palette/constants";
import { MAP_FOOTER_OBSTRUCTION_ID } from "@/lib/mapFooterCenter";
import { publishMapObstruction } from "@/lib/mapObstructions";
import { publishMobilePanelHeight } from "@/lib/mobilePanelHeight";

const mockState = {
  desktopDock: true,
  selectedPlace: null as object | null,
  sidebar: {
    activeSidebarId: null as string | null,
    activeDetailId: null as string | null,
    collapsed: true,
  },
};
const mockPopoverAction = { updatePosition: vi.fn() };

vi.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}));
vi.mock("@mui/material/useMediaQuery", () => ({
  default: () => mockState.desktopDock,
}));
vi.mock("@mui/material/Popover", () => ({
  default: ({
    action,
    anchorEl,
    children,
    open,
    slotProps,
  }: {
    action?: Ref<{ updatePosition(): void }>;
    anchorEl?: { getBoundingClientRect(): DOMRect } | HTMLElement | null;
    children: ReactNode;
    open: boolean;
    slotProps?: { paper?: { sx?: { transition?: string } } };
  }) => {
    useImperativeHandle(action, () => mockPopoverAction, []);
    const anchorRect = anchorEl?.getBoundingClientRect();
    return open ? (
      <div
        data-anchor-left={anchorRect?.left}
        data-paper-transition={slotProps?.paper?.sx?.transition}
        data-testid="layer-selector-popover"
      >
        {children}
      </div>
    ) : null;
  },
}));
vi.mock("@openmapx/core", () => ({
  useLayerStore: (sel: (s: unknown) => unknown) => sel({ activeLayer: "default" }),
  usePlaceStore: (sel: (s: unknown) => unknown) => sel({ selectedPlace: mockState.selectedPlace }),
  useSidebarStore: (sel: (s: unknown) => unknown) => sel(mockState.sidebar),
  useNavigationStore: (sel: (s: unknown) => unknown) => sel({ status: "idle" }),
}));
vi.mock("./DesktopQuickSelector", () => ({
  DesktopQuickSelector: ({ onMoreClick }: { onMoreClick: (e: unknown) => void }) => (
    <button type="button" onClick={onMoreClick}>
      more
    </button>
  ),
}));
vi.mock("./LayerDetailsPanel", () => ({
  LayerDetailsPanel: ({ variant }: { variant?: string }) => (
    <div>{variant === "sheet" ? "phone-sheet" : "map-details-panel"}</div>
  ),
}));

import { LayerSelector } from "./LayerSelector";

const quickSelectorToggle = () => screen.getByLabelText("openLayers");
const quickSelectorOpen = () => quickSelectorToggle().getAttribute("aria-expanded") === "true";

beforeEach(() => {
  mockState.desktopDock = true;
  mockState.selectedPlace = null;
  mockState.sidebar = {
    activeSidebarId: null,
    activeDetailId: null,
    collapsed: true,
  };
  mockPopoverAction.updatePosition.mockClear();
});

afterEach(() => {
  publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", null);
  publishMapObstruction("layer-test-sheet", "bottom", null);
  publishMobilePanelHeight("layer-test-sheet", null);
});

function dock(label: string): HTMLElement {
  let element = screen.getByLabelText(label).parentElement;
  while (element && getComputedStyle(element).position !== "absolute") {
    element = element.parentElement;
  }
  if (!element) throw new Error("Layer dock was not positioned");
  return element;
}

function dockBottom(label: string): string {
  return getComputedStyle(dock(label)).bottom;
}

describe("LayerSelector desktop dock", () => {
  it("stands the desktop dock on the map footer", () => {
    publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 34);
    const { rerender } = render(<LayerSelector />);
    expect(dockBottom("openLayers")).toBe("42px");

    publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 17);
    rerender(<LayerSelector />);
    expect(dockBottom("openLayers")).toBe("26px");
  });

  it("keeps the phone layer button at the top, clear of the footer and bottom sheets", () => {
    mockState.desktopDock = false;
    publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 300);
    publishMapObstruction("layer-test-sheet", "bottom", 500);
    publishMobilePanelHeight("layer-test-sheet", 400);
    const { rerender } = render(<LayerSelector />);
    const top = getComputedStyle(dock("openLayerMenu")).top;
    expect(dockBottom("openLayerMenu")).toBe("504px");

    // A taller footer shortens the available space without moving the button.
    publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 550);
    rerender(<LayerSelector />);
    expect(getComputedStyle(dock("openLayerMenu")).top).toBe(top);
    expect(dockBottom("openLayerMenu")).toBe("554px");
  });

  it("opens map type, details and tools in a bottom sheet on a phone", async () => {
    mockState.desktopDock = false;
    const user = userEvent.setup();
    render(<LayerSelector />);
    expect(screen.queryByText("phone-sheet")).toBeNull();

    await user.click(screen.getByLabelText("openLayerMenu"));
    expect(await screen.findByText("phone-sheet")).toBeDefined();
  });

  it("opens the phone sheet when asked to programmatically", async () => {
    mockState.desktopDock = false;
    render(<LayerSelector />);

    act(() => {
      window.dispatchEvent(new Event(LAYER_SELECTOR_OPEN_EVENT));
    });
    expect(await screen.findByText("phone-sheet")).toBeDefined();
  });

  it("keeps the dock reachable from its trigger and excludes hidden tiles", async () => {
    const user = userEvent.setup();
    render(<LayerSelector />);
    const dock = document.getElementById("map-layer-quick-selector");
    expect(dock).toHaveAttribute("inert");
    await user.tab();
    expect(quickSelectorToggle()).toHaveFocus();
    expect(dock).not.toHaveAttribute("inert");
    await user.tab();
    expect(screen.getByText("more")).toHaveFocus();
  });
  it("collapses the quick selector when the full map-details panel opens", async () => {
    const user = userEvent.setup();
    render(<LayerSelector />);

    await user.hover(quickSelectorToggle());
    expect(quickSelectorOpen()).toBe(true);

    // Clicking "More" from inside the quick selector never triggers its
    // mouse-leave/blur heuristics, so the panel must close it explicitly.
    await user.click(screen.getByText("more"));

    expect(screen.getByText("map-details-panel")).toBeDefined();
    expect(quickSelectorOpen()).toBe(false);
    await user.hover(quickSelectorToggle());
    expect(quickSelectorOpen()).toBe(false);
  });

  it("collapses the quick selector when the panel is opened programmatically", async () => {
    const user = userEvent.setup();
    render(<LayerSelector />);

    await user.hover(quickSelectorToggle());
    expect(quickSelectorOpen()).toBe(true);

    window.dispatchEvent(new Event(LAYER_SELECTOR_OPEN_EVENT));

    expect(await screen.findByText("map-details-panel")).toBeDefined();
    expect(quickSelectorOpen()).toBe(false);
  });

  it("puts the desktop panel away when a search starts, so it can't cover the suggestions", async () => {
    render(
      <>
        <input id={SEARCH_INPUT_ID} aria-label="search" />
        <LayerSelector />
      </>,
    );
    act(() => {
      window.dispatchEvent(new Event(LAYER_SELECTOR_OPEN_EVENT));
    });
    expect(await screen.findByText("map-details-panel")).toBeDefined();

    act(() => screen.getByRole("textbox", { name: "search" }).focus());

    await waitFor(() => expect(screen.queryByText("map-details-panel")).toBeNull());
  });

  it("keeps the desktop dock visible when an expanded sidebar has a selected place", () => {
    mockState.sidebar = {
      activeSidebarId: "place",
      activeDetailId: null,
      collapsed: false,
    };
    mockState.selectedPlace = {};

    render(<LayerSelector />);

    expect(screen.getByLabelText("openLayers")).toBeDefined();
  });

  it("hides the desktop dock when an actual detail card is open", () => {
    mockState.sidebar = {
      activeSidebarId: "directions",
      activeDetailId: "place-card",
      collapsed: false,
    };
    mockState.selectedPlace = {};

    render(<LayerSelector />);

    expect(screen.queryByLabelText("openLayers")).toBeNull();
  });

  it("keeps mobile bottom-sheet avoidance for a selected place in a sidebar", () => {
    mockState.desktopDock = false;
    mockState.sidebar = {
      activeSidebarId: "place",
      activeDetailId: null,
      collapsed: false,
    };
    mockState.selectedPlace = {};

    render(<LayerSelector />);

    expect(screen.queryByLabelText("openLayerMenu")).toBeNull();
  });

  it("keeps the mobile layer button visible when the sidebar has no selected place", () => {
    mockState.desktopDock = false;
    mockState.sidebar = {
      activeSidebarId: "directions",
      activeDetailId: null,
      collapsed: false,
    };

    render(<LayerSelector />);

    expect(screen.getByLabelText("openLayerMenu")).toBeDefined();
  });

  it("moves an open layer panel with the sidebar offset transition", async () => {
    const user = userEvent.setup();
    mockState.sidebar = {
      activeSidebarId: "directions",
      activeDetailId: null,
      collapsed: false,
    };
    const { rerender } = render(<LayerSelector />);

    await user.hover(quickSelectorToggle());
    await user.click(screen.getByText("more"));
    const popover = screen.getByTestId("layer-selector-popover");
    expect(popover).toBeDefined();
    expect(popover.getAttribute("data-anchor-left")).toBe("400");
    mockPopoverAction.updatePosition.mockClear();

    mockState.sidebar = {
      activeSidebarId: null,
      activeDetailId: null,
      collapsed: false,
    };
    rerender(<LayerSelector />);

    expect(mockPopoverAction.updatePosition).toHaveBeenCalledTimes(1);
    const movedPopover = screen.getByTestId("layer-selector-popover");
    expect(movedPopover.getAttribute("data-anchor-left")).toBe("0");
    expect(
      movedPopover
        .getAttribute("data-paper-transition")
        ?.split(",")
        .map((value) => value.trim().split(/\s+/)[0]),
    ).toContain("left");
  });
});
