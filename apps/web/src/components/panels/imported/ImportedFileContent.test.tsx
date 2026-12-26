import {
  PANEL,
  useDirectionsStore,
  useImportedGeometryStore,
  useNavigationStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { ImportedGeometryBanner } from "@/components/map/ImportedGeometryBanner";
import { showImportedGeometry } from "@/lib/importedTracks";
import { ImportedFileContent } from "./ImportedFileContent";

const fitBounds = vi.fn();
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ fitBounds }) }));
vi.mock("@/components/elevation/ElevationChart", () => ({
  ElevationChart: ({ points }: { points: unknown[] }) => <p>chart of {points.length} points</p>,
}));

function track(name: string, lng: number, heights: (number | undefined)[]): GeoJSON.Feature {
  return {
    type: "Feature",
    properties: { name },
    geometry: {
      type: "LineString",
      coordinates: heights.map((height, i) => [
        lng,
        50 + i / 100,
        ...(height === undefined ? [] : [height]),
      ]),
    },
  };
}

const point: GeoJSON.Feature = {
  type: "Feature",
  properties: { name: "Hut" },
  geometry: { type: "Point", coordinates: [8, 50] },
};

function show(...features: GeoJSON.Feature[]) {
  showImportedGeometry({ name: "hike.gpx", geojson: { type: "FeatureCollection", features } });
}

beforeEach(() => {
  fitBounds.mockClear();
  useSettingsStore.setState({ units: "metric" });
  useSidebarStore.setState({ activeSidebarId: null });
  useImportedGeometryStore.setState({ imported: null });
  useNavigationStore.setState({ status: "idle" });
});

it("opens with the length and the heights of the track in a file", async () => {
  show(point, track("", 8, [100, 200, 300, 250]));
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.IMPORTED);
  render(<ImportedFileContent />);
  expect(screen.getByText("hike.gpx")).toBeVisible();
  expect(screen.getByText("3.3 km")).toBeVisible();
  expect(await screen.findByText("chart of 4 points")).toBeVisible();
});

it("plans the way to the start of the chosen track", async () => {
  show(track("Saturday", 8, [100, 200]), track("", 9, [undefined, undefined]));
  render(<ImportedFileContent />);
  const second = screen.getByRole("button", { name: "Track 2 1.1 km" });
  await userEvent.click(second);
  expect(second).toHaveAttribute("aria-expanded", "true");
  expect(fitBounds).toHaveBeenCalledWith(
    [
      [9, 50],
      [9, 50.01],
    ],
    60,
  );
  expect(screen.queryByText(/chart of/)).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Directions to the start" }));
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.DIRECTIONS);
  expect(useDirectionsStore.getState().waypoints).toMatchObject([
    { coords: null },
    { coords: [9, 50], label: "Start of Track 2" },
  ]);
  expect(useImportedGeometryStore.getState().imported).not.toBeNull();
});

it("takes the file off the map", async () => {
  show(track("", 8, [100, 200]));
  render(<ImportedFileContent />);
  await userEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(useImportedGeometryStore.getState().imported).toBeNull();
  expect(useSidebarStore.getState().activeSidebarId).toBeNull();
});

it("leaves an open panel alone and leads to the tracks from the name of the file", async () => {
  useSidebarStore.setState({ activeSidebarId: PANEL.SAVED });
  show(track("", 8, [100, 200]));
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.SAVED);
  render(<ImportedGeometryBanner />);
  await userEvent.click(screen.getByRole("button", { name: "hike.gpx" }));
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.IMPORTED);
  expect(screen.queryByText("hike.gpx")).toBeNull();
});

it("only names the file during navigation, whose directions the panel would close", async () => {
  useSidebarStore.setState({ activeSidebarId: PANEL.DIRECTIONS });
  useNavigationStore.setState({ status: "navigating" });
  show(track("", 8, [100, 200]));
  render(<ImportedGeometryBanner />);
  await userEvent.click(screen.getByText("hike.gpx"));
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.DIRECTIONS);
});

it("lists the tracks of a large file in parts", async () => {
  show(...Array.from({ length: 101 }, () => track("", 8, [undefined, undefined])));
  render(<ImportedFileContent />);
  expect(screen.queryByText("Track 101")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show 1 more track" }));
  expect(screen.getByText("Track 101")).toBeVisible();
  expect(screen.queryByRole("button", { name: /more/ })).toBeNull();
});

it("has no panel for a file of points", () => {
  show(track("", 8, [100, 200]));
  show(point);
  expect(useSidebarStore.getState().activeSidebarId).toBeNull();
});
