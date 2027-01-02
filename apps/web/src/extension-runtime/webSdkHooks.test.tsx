// @vitest-environment jsdom

import { type Route, useNavigationStore } from "@openmapx/core";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INTERACTIVE_LAYER_IDS,
  retainInteractiveLayers,
} from "@/integration-api/map/interactiveLayers";
import { moveTrip, showGroundTrip } from "@/test/trips";
import { IntegrationSlotContext, type IntegrationSlotValue } from "./slotContext";
import {
  useAssetUrl,
  useInstalledMap,
  useIntegrationFetch,
  useMapIds,
  useMapLayerGroup,
  useNavIncidents,
  useNavigationProgress,
} from "./webSdkHooks";

const hostMapLayerGroup = vi.hoisted(() =>
  vi.fn((_group: unknown, _validate?: (group: never) => void) => {}),
);
vi.mock("@/integration-api/map/useMapLayerGroup", () => ({ useMapLayerGroup: hostMapLayerGroup }));
const hostMap = vi.hoisted(() => ({
  mapRef: { current: null },
  mapReady: false,
  styleVersion: 0,
  notifyMapReady: () => {},
  notifyStyleReload: () => {},
  flyTo: () => {},
  fitBounds: () => {},
  zoomIn: () => {},
  zoomOut: () => {},
  resetBearing: () => {},
}));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => hostMap }));

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.example/" }),
  useOptionalEnv: () => ({ apiUrl: "https://api.example/" }),
}));

function slot(value: Partial<IntegrationSlotValue> = {}) {
  const slotValue: IntegrationSlotValue = {
    integrationId: "acme",
    slot: "mapLayer",
    filesBase: null,
    ...value,
  };
  return ({ children }: { children: ReactNode }) => (
    <IntegrationSlotContext.Provider value={slotValue}>{children}</IntegrationSlotContext.Provider>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  useNavigationStore.getState().clearTrip();
});

describe("web SDK hooks", () => {
  it("useInstalledMap leaves out the host canvas's lifecycle notifications", () => {
    const { result, rerender } = renderHook(() => useInstalledMap(), { wrapper: slot() });
    const first = result.current;

    expect(Object.keys(first).sort()).toEqual(
      [
        "fitBounds",
        "flyTo",
        "mapReady",
        "mapRef",
        "resetBearing",
        "styleVersion",
        "zoomIn",
        "zoomOut",
      ].sort(),
    );
    expect(first.mapRef).toBe(hostMap.mapRef);
    rerender();
    expect(result.current).toBe(first);
  });

  it("useIntegrationFetch requests the integration's API path with credentials", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useIntegrationFetch(), { wrapper: slot() });

    await result.current("/x", { method: "POST" });

    expect(fetchMock).toHaveBeenCalledWith("https://api.example/api/integrations/acme/x", {
      credentials: "include",
      method: "POST",
    });
  });

  it("useAssetUrl builds file URLs and throws without files", () => {
    const base = "https://api.example/api/integration-files/acme/abc";
    const withFiles = renderHook(() => useAssetUrl(), { wrapper: slot({ filesBase: base }) });
    expect(withFiles.result.current("icons/dot.svg")).toBe(`${base}/assets/icons/dot.svg`);

    const withoutFiles = renderHook(() => useAssetUrl(), { wrapper: slot() });
    expect(() => withoutFiles.result.current("icons/dot.svg")).toThrow(/acme/);
  });

  it("useNavigationProgress is null while idle", () => {
    useNavigationStore.setState({ status: "idle", progress: null });
    const { result } = renderHook(() => useNavigationProgress());
    expect(result.current).toBeNull();
  });

  it("useNavIncidents reports the incidents ahead on a live trip", () => {
    const { result } = renderHook(() => useNavIncidents());
    expect(result.current).toEqual({ incidents: [] });

    const route = { mode: "driving", distance: 90_000, geometry: [] } as unknown as Route;
    const routeIncidents = [1_000, 20_000, 40_000].map((alongMeters) => ({ alongMeters }) as never);
    act(() => showGroundTrip(route, { routeIncidents }));
    expect(result.current.incidents).toEqual([{ alongMeters: 1_000 }, { alongMeters: 20_000 }]);

    act(() => moveTrip({ progress: { alongMeters: 16_000 } as never }));
    expect(result.current.incidents).toEqual([{ alongMeters: 20_000 }, { alongMeters: 40_000 }]);
    act(() => moveTrip({ connectivity: "offline" }));
    expect(result.current.incidents).toEqual([]);
  });

  it("useNavIncidents drops an incident at its deadline without another answer", () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useNavIncidents());
      const route = { mode: "driving", distance: 90_000, geometry: [] } as unknown as Route;
      const short = { alongMeters: 1_000, expiresAtMs: Date.now() + 5_000 };
      const open = { alongMeters: 2_000 };
      act(() => showGroundTrip(route, { routeIncidents: [short, open] as never }));
      act(() => moveTrip({ connectivity: "online", progress: { alongMeters: 0 } as never }));
      expect(result.current.incidents).toEqual([short, open]);
      act(() => vi.advanceTimersByTime(5_000));
      expect(result.current.incidents).toEqual([open]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retainInteractiveLayers adds the layers and removes them again", () => {
    const remove = retainInteractiveLayers(["ext:acme:a", "ext:acme:b"]);
    expect(INTERACTIVE_LAYER_IDS.has("ext:acme:a")).toBe(true);
    expect(INTERACTIVE_LAYER_IDS.has("ext:acme:b")).toBe(true);
    remove();
    expect(INTERACTIVE_LAYER_IDS.has("ext:acme:a")).toBe(false);
    expect(INTERACTIVE_LAYER_IDS.has("ext:acme:b")).toBe(false);
  });

  it("retainInteractiveLayers leaves layers it did not add in place", () => {
    const remove = retainInteractiveLayers(["category-results-layer"]);
    remove();
    expect(INTERACTIVE_LAYER_IDS.has("category-results-layer")).toBe(true);
  });

  it("useMapIds prefixes ids with the slot's integration", () => {
    const { result } = renderHook(() => useMapIds(), { wrapper: slot() });
    expect(result.current.layer("dots")).toBe("ext:acme:dots");
  });

  it("useMapLayerGroup hands the host hook a check of the integration's prefix", () => {
    renderHook(() => useMapLayerGroup(null), { wrapper: slot() });
    const validate = hostMapLayerGroup.mock.calls.at(-1)?.[1];
    if (!validate) throw new Error("no check passed");
    const group = (layerId: string) => ({
      sources: {},
      layers: [{ id: layerId, slot: "overlay-points", type: "background" }],
    });
    expect(() => validate(group("ext:acme:dots") as never)).not.toThrow();
    expect(() => validate(group("dots") as never)).toThrow(
      /layer "dots" must start with "ext:acme:"/,
    );
  });
});

it("keeps layers interactive until both SDK owners and the arbiter release them", async () => {
  const { registerMapOverlayInteraction } = await import(
    "@/integration-api/map/mapInteractionArbiter"
  );
  const map = { on: vi.fn(), off: vi.fn() } as unknown as Parameters<
    typeof registerMapOverlayInteraction
  >[0];
  const id = "ext:acme:shared";
  const first = retainInteractiveLayers([id, id]);
  const second = retainInteractiveLayers([id]);
  const last = registerMapOverlayInteraction(map, {
    id: "owner",
    layerIds: [id],
    priority: 1,
    onClick: vi.fn(),
  });
  first();
  first();
  expect.soft(INTERACTIVE_LAYER_IDS.has(id)).toBe(true);
  second();
  expect.soft(INTERACTIVE_LAYER_IDS.has(id)).toBe(true);
  last();
  expect(INTERACTIVE_LAYER_IDS.has(id)).toBe(false);
});
