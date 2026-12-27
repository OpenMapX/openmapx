import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeMap } from "@/test";
import { drawnRoutes } from "./RouteLayer.test-support";

const fake = createFakeMap({
  styleLoaded: true,
  project: ([lng, lat]) => ({ x: 200 + lng * 600, y: 200 + lat * 300 }),
});

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: { current: fake.map }, mapReady: true, fitBounds: vi.fn() }),
}));
vi.mock("@/integration-api/map/useDrawnDirectionsRoutes", () => ({
  useDrawnDirectionsRoutes: () =>
    drawnRoutes([
      {
        geometry: [
          [0, 0],
          [1, 1],
        ],
        duration: 1200,
        distance: 2000,
      },
    ]),
}));
vi.mock("@/integration-api/overlay/useMapAttributions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMapAttributions: vi.fn(),
}));
vi.mock("@/lib/routeAttributions", () => ({ routeAttributions: () => [] }));
vi.mock("@openmapx/integration-framework/react", () => {
  const registry = {};
  return { useIntegrationRegistry: () => registry };
});
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (_key: string, values?: Record<string, string>) => values?.duration ?? "",
}));
vi.mock("maplibre-gl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("maplibre-gl")>()),
  get Marker() {
    throw new Error("marker class unavailable");
  },
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDataSources: () => ({ data: { sources: [] } }),
  useDirectionsStore: (selector?: (s: unknown) => unknown) => {
    const storeState = { waypoints: [{ coords: [0, 0] }], setActiveRouteIndex: vi.fn() };
    return selector ? selector(storeState) : storeState;
  },
}));

import { RouteLayer } from "./RouteLayer";

afterEach(cleanup);

describe("RouteLayer marker loading", () => {
  it("reports an unavailable Marker class and retries on a later map move", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(<RouteLayer />);
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining("route pills"),
          expect.any(Error),
        ),
      );
      fake.emit("moveend");
      await waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    } finally {
      error.mockRestore();
    }
  });
});
