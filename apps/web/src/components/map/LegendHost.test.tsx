// @vitest-environment jsdom

import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import { useTravelTimeStore } from "@integrations/overlay-tool-travel-time/store";
import { createOverlayStore, useNavigationStore, useSidebarStore } from "@openmapx/core";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAP_FOOTER_OBSTRUCTION_ID,
  publishMapFooterBox,
  publishMapFooterCenterCovered,
} from "@/lib/mapFooterCenter";
import { publishMapObstruction } from "@/lib/mapObstructions";
import { LegendHost } from "./LegendHost";

// The catalogue knows no label key, so a legend's tab shows the integration's name.
vi.mock("next-intl", () => ({
  useTranslations: () => Object.assign((key: string) => key, { has: () => false }),
}));

// A code legend stands in as a marker, so the test sees where the host mounts it.
vi.mock("@/extension-runtime/IntegrationSlot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/extension-runtime/IntegrationSlot")>()),
  IntegrationSlot: ({ integration }: { integration: IntegrationMetadata }) => (
    <div data-testid={`legend-slot-${integration.id}`} />
  ),
}));

const map = vi.hoisted(() => ({ container: null as HTMLElement | null }));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: map.container && { getContainer: () => map.container } },
    mapReady: map.container !== null,
  }),
}));

const sheet = vi.hoisted(() => ({
  clearance: 0,
  track: null as import("@/lib/sheetFollow").SheetFollowTrack | null,
}));

vi.mock("@/lib/mobilePanelHeight", () => ({
  useMobilePanelClearance: () => sheet.clearance,
  useWindowHeight: () => 800,
}));

vi.mock("@/lib/sheetFollow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sheetFollow")>()),
  useSheetFollowTrack: () => sheet.track,
}));

const registry = new IntegrationRegistry([
  {
    id: "overlay-tool-measurement",
    name: "Measurement",
    enabled: true,
    domains: ["map-overlay"],
    isBuiltIn: false,
    frontend: {
      mapLayer: true,
      legend: true,
      layerSelector: {
        group: "map-tools",
        labelKey: "measure",
        icon: "straighten",
        preview: "preview.svg",
      },
      overlay: { excludes: [] },
    },
  },
  {
    id: "overlay-tool-travel-time",
    name: "Travel time",
    enabled: true,
    domains: ["map-overlay"],
    isBuiltIn: false,
    frontend: {
      mapLayer: true,
      legend: true,
      layerSelector: {
        group: "map-tools",
        labelKey: "travelTime",
        icon: "timer",
        preview: "preview.svg",
      },
      overlay: { excludes: [] },
    },
  },
] satisfies IntegrationMetadata[]);

function renderHost() {
  return render(
    <IntegrationRegistryContext.Provider value={registry}>
      <LegendHost />
    </IntegrationRegistryContext.Provider>,
  );
}

afterEach(() => {
  act(() => {
    useMeasurementStore.getState().deactivate();
    useTravelTimeStore.getState().deactivate();
    useSidebarStore.getState().closeAll();
    useNavigationStore.setState({ status: "idle" });
    publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", null);
    publishMapObstruction("legend-test-sheet", "bottom", null);
    publishMapFooterCenterCovered(false);
  });
  sheet.clearance = 0;
  sheet.track = null;
  act(() => publishMapFooterBox({ docked: false, height: 0 }));
});

describe("LegendHost", () => {
  // The box the legends and tools stand in, positioned over the map's bottom edge.
  const anchor = () => document.querySelector<HTMLElement>("[data-legend-anchor]");

  it("shows and releases the host for each independent standalone tool", () => {
    renderHost();
    expect(anchor()).toBeNull();
    act(() => useMeasurementStore.getState().activate());
    expect(anchor()).toBeInTheDocument();
    // A tool is a toolbar with its own close button; there is no legend to fold.
    expect(screen.queryByRole("button", { name: "showLegend" })).toBeNull();
    act(() => useMeasurementStore.getState().deactivate());
    expect(anchor()).toBeNull();
    act(() => useTravelTimeStore.getState().activate());
    expect(anchor()).toBeInTheDocument();
    act(() => useTravelTimeStore.getState().deactivate());
    expect(anchor()).toBeNull();
  });

  function hostRules(): string {
    const host = anchor();
    return [...document.querySelectorAll("style")]
      .map((style) => style.textContent ?? "")
      .filter((css) => css.includes(`.${host?.classList[1]}{`))
      .join(" ");
  }

  function bottomRule(): string {
    const host = anchor();
    return [...document.querySelectorAll("style")]
      .map((style) => style.textContent ?? "")
      .filter((css) => css.includes(`.${host?.classList[1]}{bottom:`))
      .join(" ");
  }

  it("stands the legend on a footer whose credits run under the toggle", () => {
    useMeasurementStore.getState().activate();
    act(() => {
      publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 34);
      publishMapFooterCenterCovered(true);
    });
    renderHost();
    expect(bottomRule()).toContain("bottom:34px");

    act(() => publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 60));
    expect(bottomRule()).toContain("bottom:60px");

    act(() => publishMapFooterCenterCovered(false));
    expect(bottomRule()).toContain("bottom:var(--omx-safe-bottom)");
  });

  it("rides a phone sheet's top edge while the footer leaves its column free", () => {
    sheet.clearance = 240;
    useMeasurementStore.getState().activate();
    act(() => publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 274));
    renderHost();

    // Phones ride the sheet; wider screens, which have no sheet, stay flush.
    expect(bottomRule()).toMatch(
      /min-width:0px\)\{[^}]*\{bottom:240px;.*min-width:600px\)\{[^}]*\{bottom:var\(--omx-safe-bottom\);/,
    );
  });

  it("stands on the footer riding a phone sheet instead of covering its credits", () => {
    sheet.clearance = 240;
    useMeasurementStore.getState().activate();
    act(() => {
      publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 274);
      publishMapFooterCenterCovered(true);
    });
    renderHost();

    expect(bottomRule()).toContain("bottom:274px");
    expect(bottomRule()).not.toContain("bottom:240px");
  });

  it("follows the footer itself, not a moving sheet's settled extent", () => {
    useMeasurementStore.getState().activate();
    act(() => {
      publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 274);
      publishMapObstruction("legend-test-sheet", "bottom", 500);
      publishMapFooterCenterCovered(true);
    });
    renderHost();
    expect(bottomRule()).toContain("bottom:274px");

    // The sheet's own registration keeps its settled height for the camera
    // while the footer already rides the sheet down.
    act(() => publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 180));
    expect(bottomRule()).toContain("bottom:180px");
  });

  it("moves with its anchor in the same frame instead of easing after it", () => {
    useMeasurementStore.getState().activate();
    renderHost();

    const host = anchor();
    if (!host) throw new Error("no legend anchor");
    const transition = getComputedStyle(host).transition;
    expect(transition).not.toMatch(/(^|,)\s*(bottom|all)(\s|$)/);
  });

  describe("while a sheet drives the follow on the compositor", () => {
    const track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };

    it("rides the sheet's top edge over the sheet's scroll range", () => {
      sheet.clearance = 240;
      sheet.track = track;
      useMeasurementStore.getState().activate();
      renderHost();

      // Static at the zero-height edge; the scroll timeline lifts it by the sheet.
      expect(bottomRule()).toMatch(/min-width:0px\)\{[^}]*\{bottom:0px;/);
      expect(hostRules()).toContain("animation-timeline:--omx-sheet-follow;");
      expect(hostRules()).toContain("animation-range:4px 444px;");
      expect(hostRules()).toContain("--omx-sheet-follow-travel:440px;");
    });

    it("stands on the undocked footer, by its height, when its credits run under the tab", () => {
      sheet.clearance = 240;
      sheet.track = track;
      useMeasurementStore.getState().activate();
      act(() => {
        publishMapFooterBox({ docked: false, height: 34 });
        publishMapFooterCenterCovered(true);
        // The live extent moves with the sheet; the follow must not read it.
        publishMapObstruction(MAP_FOOTER_OBSTRUCTION_ID, "bottom", 274);
      });
      renderHost();

      expect(bottomRule()).toMatch(/min-width:0px\)\{[^}]*\{bottom:34px;/);
      expect(hostRules()).toContain("animation-range:4px 444px;");
    });
  });
});

describe("LegendHost with several overlay legends", () => {
  const legendOverlay = (name: string): IntegrationMetadata => ({
    id: `overlay-${name}`,
    name,
    enabled: true,
    isBuiltIn: true,
    domains: ["map-overlay"],
    frontend: {
      mapLayer: true,
      layerSelector: {
        group: "map-details",
        labelKey: name,
        icon: "layers",
        preview: "preview.svg",
      },
      overlay: {
        id: name,
        legend: {
          kind: "categorical",
          title: `${name} title`,
          items: [{ color: "#f00", label: name }],
        },
      },
    },
  });
  const legends = new IntegrationRegistry([legendOverlay("alpha"), legendOverlay("beta")]);
  const alpha = createOverlayStore({ overlayId: "alpha", extra: {} });
  const beta = createOverlayStore({ overlayId: "beta", extra: {} });

  afterEach(() => {
    act(() => {
      alpha.getState().closePanel();
      beta.getState().closePanel();
    });
  });

  it("shows one legend at a time, the one turned on last, behind a tab each", () => {
    render(
      <IntegrationRegistryContext.Provider value={legends}>
        <LegendHost />
      </IntegrationRegistryContext.Provider>,
    );
    act(() => alpha.getState().openPanel());
    act(() => beta.getState().openPanel());

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["alpha", "beta"]);
    expect(screen.getByRole("tab", { name: "beta" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("beta title")).toBeInTheDocument();
    expect(screen.queryByText("alpha title")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "alpha" }));
    expect(screen.getByText("alpha title")).toBeInTheDocument();
    expect(screen.queryByText("beta title")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "hideLegend" }));
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("button", { name: "showLegend" })).toBeInTheDocument();
  });
});

describe("LegendHost with an installed toolbar legend", () => {
  const ruler: IntegrationMetadata = {
    id: "acme-ruler",
    name: "Acme ruler",
    enabled: true,
    isBuiltIn: false,
    domains: ["map-overlay"],
    files: { digest: "a".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: [] },
    frontend: { mapLayer: true, legend: true, legendKind: "toolbar", overlay: {} },
  };
  const card: IntegrationMetadata = {
    id: "overlay-gamma",
    name: "gamma",
    enabled: true,
    isBuiltIn: true,
    domains: ["map-overlay"],
    frontend: {
      mapLayer: true,
      overlay: {
        id: "gamma",
        legend: { kind: "categorical", title: "gamma title", items: [{ color: "#0f0" }] },
      },
    },
  };
  const rulerStore = createOverlayStore({ overlayId: "acme-ruler", extra: {} });
  const gammaStore = createOverlayStore({ overlayId: "gamma", extra: {} });

  afterEach(() => {
    act(() => {
      rulerStore.getState().closePanel();
      gammaStore.getState().closePanel();
    });
  });

  it("mounts an installed toolbar legend above the card while its overlay is open", () => {
    render(
      <IntegrationRegistryContext.Provider value={new IntegrationRegistry([card, ruler])}>
        <LegendHost />
      </IntegrationRegistryContext.Provider>,
    );
    const anchor = () => document.querySelector<HTMLElement>("[data-legend-anchor]");
    const toolbar = () => screen.queryByTestId("legend-slot-acme-ruler");
    expect(anchor()).toBeNull();

    act(() => rulerStore.getState().openPanel());
    expect(anchor()).toBeInTheDocument();
    expect(toolbar()).toBeInTheDocument();
    // A toolbar is not a card legend: no tab and no card for it.
    expect(screen.queryByRole("region", { name: "legend" })).toBeNull();

    act(() => gammaStore.getState().openPanel());
    const region = screen.getByRole("region", { name: "legend" });
    expect(region).toHaveTextContent("gamma title");
    expect(region).not.toContainElement(toolbar());
    // The anchor stacks its children bottom-up, so a later child sits above.
    const children = [...(anchor()?.children ?? [])];
    expect(children.indexOf(toolbar() as HTMLElement)).toBeGreaterThan(children.indexOf(region));

    act(() => rulerStore.getState().closePanel());
    expect(toolbar()).toBeNull();
    expect(screen.getByRole("region", { name: "legend" })).toBeInTheDocument();
  });

  it("mounts no legend for an integration that lost its overlay id", () => {
    const rival: IntegrationMetadata = {
      ...ruler,
      id: "acme-gamma",
      frontend: { legend: true, overlay: { id: "gamma", legend: card.frontend?.overlay?.legend } },
    };
    render(
      <IntegrationRegistryContext.Provider value={new IntegrationRegistry([rival, card])}>
        <LegendHost />
      </IntegrationRegistryContext.Provider>,
    );
    act(() => gammaStore.getState().openPanel());
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.getAllByText("gamma title")).toHaveLength(1);
  });
});

describe("LegendHost beside a card on the map", () => {
  const overlay: IntegrationMetadata = {
    id: "overlay-delta",
    name: "delta",
    enabled: true,
    isBuiltIn: true,
    domains: ["map-overlay"],
    frontend: {
      mapLayer: true,
      overlay: {
        id: "delta",
        legend: { kind: "categorical", title: "delta title", items: [{ color: "#00f" }] },
      },
    },
  };
  const store = createOverlayStore({ overlayId: "delta", extra: {} });
  const box = (left: number, top: number, width: number, height: number) =>
    new DOMRect(left, top, width, height);
  const legend = () => screen.queryByRole("region", { name: "legend" });

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    map.container = document.body.appendChild(document.createElement("div"));
    // The legend stands at the bottom of the map, in its middle.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const at = this.dataset.at?.split(",").map(Number);
      return at ? box(at[0] ?? 0, at[1] ?? 0, 300, 200) : box(400, 500, 400, 300);
    });
  });
  afterEach(() => {
    act(() => store.getState().closePanel());
    map.container?.remove();
    map.container = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** As MapLibre does for whichever layer opens one: a child of the map's own element. */
  async function openCard(at: string): Promise<HTMLElement> {
    const card = document.createElement("div");
    card.className = "maplibregl-popup omx-popup";
    card.dataset.at = at;
    await act(async () => void map.container?.append(card));
    return card;
  }
  function renderLegend() {
    render(
      <IntegrationRegistryContext.Provider value={new IntegrationRegistry([overlay])}>
        <LegendHost />
      </IntegrationRegistryContext.Provider>,
    );
    act(() => store.getState().openPanel());
  }

  it("folds while a card would open underneath it, and comes back with the card gone", async () => {
    renderLegend();
    expect(legend()).toBeInTheDocument();
    const card = await openCard("500,400");
    expect(legend()).toBeNull();
    await act(async () => card.remove());
    expect(legend()).toBeInTheDocument();
  });

  it("stays beside a card that has the map to itself", async () => {
    renderLegend();
    await openCard("20,100");
    expect(legend()).toBeInTheDocument();
  });

  it("unfolds over the card for whoever asks for it, until the next card", async () => {
    renderLegend();
    const first = await openCard("500,400");
    fireEvent.click(screen.getByRole("button", { name: "showLegend" }));
    expect(legend()).toBeInTheDocument();
    await act(async () => first.remove());
    await openCard("520,420");
    expect(legend()).toBeNull();
  });

  it("stays hidden after the card for whoever had hidden it", async () => {
    renderLegend();
    fireEvent.click(screen.getByRole("button", { name: "hideLegend" }));
    const card = await openCard("500,400");
    await act(async () => card.remove());
    expect(legend()).toBeNull();
  });
});
