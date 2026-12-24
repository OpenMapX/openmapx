// @vitest-environment jsdom

import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, assert, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

// Off-map by default (the overlay commands below don't need one); the map
// actions suite swaps a context in.
const mapCtx = vi.hoisted(() => ({ current: null as { resetBearing: () => void } | null }));
vi.mock("@/integration-api/map/MapContext", () => ({ useMapOptional: () => mapCtx.current }));

const alignState = vi.hoisted(() => ({ available: true, align: vi.fn() }));
vi.mock("@/lib/useAlignToStreets", () => ({ useAlignToStreets: () => alignState }));

const capabilities = vi.hoisted(() => ({
  data: { services: {} as Record<string, { available: boolean }> },
}));
const toggleOverlayMock = vi.fn();
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    toggleOverlay: (...args: [string, unknown]) => {
      toggleOverlayMock(...args);
      return (actual.toggleOverlay as (...a: [string, unknown]) => unknown)(...args);
    },
    useSession: () => ({ data: null }),
    useCapabilities: () => capabilities,
    // The Parking command is gated on a stored record; this suite covers the
    // overlay commands, so the garage stays empty.
    useParkedLocations: () => ({ data: [] }),
  };
});

import {
  createOverlayStore,
  getRegisteredOverlayStore,
  isOverlayActive,
  type OverlayStoreBase,
  registerOverlayEntry,
  useLayerStore,
} from "@openmapx/core";
import { useCommandSources } from "./useCommandSources";

const FALLBACK: OverlayStoreBase = {
  panelOpen: false,
  layerVisible: false,
  userRevision: 0,
  openPanel: () => {},
  closePanel: () => {},
  setLayerVisible: () => {},
};

const TEST_INTEGRATION = {
  id: "overlay-traffic-flow",
  name: "Traffic flow",
  enabled: true,
  domains: ["map-overlay"],
  isBuiltIn: false,
  frontend: {
    overlay: { id: "traffic-flow", excludes: [] as string[], minZoom: 0 },
  },
};

function wrapper({ children }: { children: ReactNode }) {
  const registry = new IntegrationRegistry([TEST_INTEGRATION]);
  return (
    <IntegrationRegistryContext.Provider value={registry}>
      {children}
    </IntegrationRegistryContext.Provider>
  );
}

const onNotify = vi.fn();
const options = { openShortcutsDialog: () => {}, onNotify };

const shareCurrentUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/deepLink", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  shareCurrentUrl,
}));

describe("useCommandSources map tools", () => {
  it("starts a tool and makes way for it, then stops it and stays", () => {
    const tool = {
      ...TEST_INTEGRATION,
      id: "overlay-tool-measurement",
      frontend: { overlay: { id: "measurement", excludes: [] as string[] } },
    };
    const { result } = renderHook(() => useCommandSources(options), {
      wrapper: ({ children }) => (
        <IntegrationRegistryContext.Provider value={new IntegrationRegistry([tool])}>
          {children}
        </IntegrationRegistryContext.Provider>
      ),
    });
    const command = result.current.find(({ id }) => id === "overlays.measurement");
    assert.isDefined(command);
    expect(command.isActive?.()).toBe(false);
    // `false` keeps the palette open.
    expect(command.run()).toBeUndefined();
    expect(useMeasurementStore.getState().isActive).toBe(true);
    expect(command.isActive?.()).toBe(true);
    expect(command.run()).toBe(false);
    expect(useMeasurementStore.getState().isActive).toBe(false);
    expect(toggleOverlayMock).not.toHaveBeenCalled();
  });
});

describe("useCommandSources overlay commands", () => {
  it("toggles an overlay command with an explicit 'user' origin", () => {
    createOverlayStore({ overlayId: "traffic-flow", extra: {} });
    registerOverlayEntry({
      id: "traffic-flow",
      getState: () => getRegisteredOverlayStore("traffic-flow")?.getState() ?? FALLBACK,
      useActive: () => false,
      excludes: [],
    });

    const { result } = renderHook(() => useCommandSources(options), {
      wrapper,
    });

    const command = result.current.find((c) => c.id === "overlays.traffic-flow");
    assert.isDefined(command, "no traffic-flow overlay command");

    expect(isOverlayActive("traffic-flow")).toBe(false);
    command.run();

    expect(toggleOverlayMock).toHaveBeenCalledWith("traffic-flow", { kind: "user" });
    expect(isOverlayActive("traffic-flow")).toBe(true);
  });

  it("offers no command for an overlay without a source on this instance", () => {
    capabilities.data = { services: { "overlay-traffic-flow": { available: false } } };
    try {
      const { result } = renderHook(() => useCommandSources(options), {
        wrapper,
      });
      expect(result.current.map((c) => c.id)).not.toContain("overlays.traffic-flow");
    } finally {
      capabilities.data = { services: {} };
    }
  });

  it("offers no command for an integration that lost its overlay id", () => {
    const rival = { ...TEST_INTEGRATION, id: "acme-traffic", name: "Acme traffic" };
    const builtIn = { ...TEST_INTEGRATION, isBuiltIn: true };
    const registry = new IntegrationRegistry([rival, builtIn]);
    const { result } = renderHook(() => useCommandSources(options), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <IntegrationRegistryContext.Provider value={registry}>
          {children}
        </IntegrationRegistryContext.Provider>
      ),
    });
    const overlayCommands = result.current.filter((c) => c.id === "overlays.traffic-flow");
    // The keywords name the integration behind the one command: the built-in.
    expect(overlayCommands.map((c) => c.keywords)).toEqual([
      ["traffic-flow", "overlay-traffic-flow"],
    ]);
  });
});

describe("useCommandSources map orientation commands", () => {
  const resetBearing = vi.fn();

  afterEach(() => {
    mapCtx.current = null;
    alignState.available = true;
    alignState.align.mockClear();
    resetBearing.mockClear();
  });

  function commands() {
    return renderHook(() => useCommandSources(options), { wrapper }).result.current;
  }

  it("runs align and north-up on a map route", () => {
    mapCtx.current = { resetBearing };
    const out = commands();

    const alignCommand = out.find((c) => c.id === "actions.alignToStreets");
    alignCommand?.run();
    expect(alignState.align).toHaveBeenCalledTimes(1);

    const northCommand = out.find((c) => c.id === "actions.northUp");
    northCommand?.run();
    expect(resetBearing).toHaveBeenCalledTimes(1);
  });

  it("drops align while the map cannot be aligned but keeps north-up", () => {
    mapCtx.current = { resetBearing };
    alignState.available = false;
    const out = commands();

    expect(out.find((c) => c.id === "actions.alignToStreets")).toBeUndefined();
    expect(out.find((c) => c.id === "actions.northUp")).toBeDefined();
  });

  it("offers neither off the map", () => {
    const out = commands();

    expect(out.find((c) => c.id === "actions.alignToStreets")).toBeUndefined();
    expect(out.find((c) => c.id === "actions.northUp")).toBeUndefined();
  });
});

describe("useCommandSources globe commands", () => {
  afterEach(() => {
    act(() => {
      useLayerStore.setState({ globeView: false });
      // Through the setter, so the stored preference is reset as well.
      useLayerStore.getState().setGlobeLighting(true);
    });
  });

  it("offers day and night only with globe view and toggles it", () => {
    useLayerStore.setState({ globeView: false, globeLighting: true });
    const offGlobe = renderHook(() => useCommandSources(options), {
      wrapper,
    }).result.current;
    expect(offGlobe.find((c) => c.id === "layers.globe-lighting")).toBeUndefined();

    act(() => useLayerStore.setState({ globeView: true }));
    const { result } = renderHook(() => useCommandSources(options), {
      wrapper,
    });
    const command = result.current.find((c) => c.id === "layers.globe-lighting");
    expect(command?.isActive?.()).toBe(true);
    act(() => {
      command?.run();
    });
    expect(useLayerStore.getState().globeLighting).toBe(false);
  });

  it("offers day and night in the 3D view", () => {
    useLayerStore.setState({ globeView: false, globeLighting: true });
    const threeD = createOverlayStore({ overlayId: "3d-buildings", extra: {} });
    act(() => threeD.getState().setLayerVisible(true));
    const { result } = renderHook(() => useCommandSources(options), {
      wrapper,
    });
    expect(result.current.find((c) => c.id === "layers.globe-lighting")).toBeDefined();
    act(() => threeD.getState().setLayerVisible(false));
    expect(result.current.find((c) => c.id === "layers.globe-lighting")).toBeUndefined();
  });
});

it.each([
  ["copied", ["mapContextMenu.linkCopied"]],
  ["unavailable", ["mapContextMenu.shareFailed"]],
  // The system's own dialog has already answered.
  ["shared", []],
  ["cancelled", []],
])("says what became of a shared map: %s", async (result, messages) => {
  onNotify.mockClear();
  shareCurrentUrl.mockResolvedValue(result);
  const { result: commands } = renderHook(() => useCommandSources(options), { wrapper });

  await act(async () => commands.current.find((c) => c.id === "actions.share")?.run());

  expect(onNotify.mock.calls.flat()).toEqual(messages);
});
