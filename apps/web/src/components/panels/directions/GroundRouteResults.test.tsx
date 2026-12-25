import { type Route, useDirectionsStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "@/lib/downloadFile";
import { parseGeoFile } from "@/lib/importGeoFile";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { createQueryWrapper, nth } from "@/test";
import { createNativeShellScope } from "@/test/nativeShell";
import { GroundRouteDetails } from "./GroundRouteResults";

vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ getAll: () => [], findDataSource: () => undefined }),
}));
vi.mock("@/components/elevation/ElevationProfile", () => ({ ElevationProfile: () => null }));
vi.mock("@/lib/downloadFile", () => ({ downloadFile: vi.fn() }));

const ORIGIN: [number, number] = [13.3777, 52.5163];
const VIA: [number, number] = [13.4397, 52.505];
const DESTINATION: [number, number] = [13.295, 52.52];
const route: Route = {
  mode: "cycling",
  distance: 15_200,
  duration: 3_000,
  geometry: [ORIGIN, [13.4, 52.51], VIA, DESTINATION],
  legs: [],
  steps: [],
  contributors: [{ sourceId: "osm", name: "OpenStreetMap" }],
};

function renderDetails(wrap: (view: ReactNode) => ReactNode = (view) => view) {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      {wrap(
        <GroundRouteDetails
          displayed={{
            routes: [route],
            provider: "routing-valhalla",
            waypoints: [],
            activeRouteIndex: 0,
          }}
          routeIndex={0}
          waypoints={useDirectionsStore.getState().waypoints}
          onBack={() => {}}
        />,
      )}
    </NextIntlClientProvider>,
    { wrapper: createQueryWrapper() },
  );
}

beforeEach(() => {
  useDirectionsStore.setState({
    mode: "cycling",
    waypoints: [
      { id: "a", label: "Brandenburg Gate", coords: ORIGIN, type: "origin" },
      { id: "b", label: "East Side Gallery", coords: VIA, type: "waypoint" },
      { id: "c", label: "Charlottenburg", coords: DESTINATION, type: "destination" },
    ],
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("exporting a planned route", () => {
  it("saves the path and its stops in a GPX file that OpenMapX opens again", async () => {
    renderDetails();
    fireEvent.click(screen.getByRole("button", { name: "Export as GPX" }));

    const [file, filename] = nth(vi.mocked(downloadFile).mock.calls, 0);
    expect(filename).toBe("Brandenburg Gate – Charlottenburg.gpx");
    expect(file.type).toBe("application/gpx+xml");
    const opened = parseGeoFile(filename, await file.text());
    expect(
      opened?.features.map(({ geometry, properties }) => [properties?.name, geometry]),
    ).toEqual(
      expect.arrayContaining([
        ["Brandenburg Gate – Charlottenburg", { type: "LineString", coordinates: route.geometry }],
        ["Brandenburg Gate", { type: "Point", coordinates: ORIGIN }],
        ["East Side Gallery", { type: "Point", coordinates: VIA }],
        ["Charlottenburg", { type: "Point", coordinates: DESTINATION }],
      ]),
    );
  });

  it("is left out of the phone app, whose web view cannot save files", () => {
    const { scope } = createNativeShellScope(() => undefined, "nonce-export");
    renderDetails((view) => (
      <MobileRuntimeProvider webBuildId="web-build-1" scope={scope}>
        {view}
      </MobileRuntimeProvider>
    ));
    expect(screen.queryByRole("button", { name: "Export as GPX" })).toBeNull();
  });
});
