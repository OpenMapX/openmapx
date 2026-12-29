import {
  PANEL,
  useDirectionsStore,
  useImportedGeometryStore,
  useNavigationStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { ImportedGeometryBanner } from "@/components/map/ImportedGeometryBanner";
import { showImportedGeometry } from "@/lib/importedTracks";
import { ImportedFileContent } from "./ImportedFileContent";

const fitBounds = vi.fn();
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ fitBounds }) }));
const startGround = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/trip/useStartNavigation", () => ({
  useStartNavigation: () => ({ startGround }),
}));
const app = vi.hoisted(() => ({ isInstalledShell: false, handshake: null as unknown }));
vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({ useMobileRuntimeContext: () => app }));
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
  startGround.mockReset().mockResolvedValue({ ok: true });
  Object.assign(app, { isInstalledShell: false, handshake: null });
  useSettingsStore.setState({ units: "metric" });
  useSidebarStore.setState({ activeSidebarId: null });
  useImportedGeometryStore.getState().clearImported();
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

it("frames a split track across the date line and sends its original start to Directions", async () => {
  show(track("Other", 8, [100, 200]), {
    type: "Feature",
    properties: { name: "Crossing" },
    geometry: {
      type: "MultiLineString",
      coordinates: [
        [
          [-179.75, 50],
          [-180, 50],
        ],
        [
          [180, 50],
          [179.75, 50],
        ],
      ],
    },
  });
  render(<ImportedFileContent />);
  await userEvent.click(screen.getByRole("button", { name: /Crossing/ }));
  expect(fitBounds).toHaveBeenCalledWith(
    [
      [179.75, 50],
      [180.25, 50],
    ],
    60,
  );
  await userEvent.click(screen.getByRole("button", { name: "Directions to the start" }));
  expect(useDirectionsStore.getState().waypoints[1]?.coords).toEqual([-179.75, 50]);
});

it("follows the chosen track on foot or by bike as it is", async () => {
  show(track("Saturday", 8, [100, 200]), track("Sunday", 9, [undefined, undefined]));
  render(<ImportedFileContent />);
  await userEvent.click(screen.getByRole("button", { name: "Sunday 1.1 km" }));
  await userEvent.click(screen.getByRole("button", { name: "Follow" }));
  expect(screen.getByRole("menuitem", { name: "By bike 4 min" })).toBeVisible();
  await userEvent.click(screen.getByRole("menuitem", { name: "On foot 17 min" }));

  expect(startGround).toHaveBeenCalledOnce();
  expect(startGround.mock.calls[0]?.[0]).toMatchObject({
    followsTrack: true,
    mode: "walking",
    route: {
      geometry: [
        [9, 50],
        [9, 50.01],
      ],
    },
    destinationWaypoints: [[9, 50.01]],
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("turns the chosen track round for its heights, the way to it and the guidance", async () => {
  show(track("Saturday", 8, [100, 200]), track("Sunday", 9, [100, 150, 300, 250]));
  render(<ImportedFileContent />);
  await userEvent.click(screen.getByRole("button", { name: "Sunday 3.3 km" }));
  expect(screen.getByText("+200 m")).toBeVisible();
  fitBounds.mockClear();

  const reverse = screen.getByRole("button", { name: "Reverse direction" });
  expect(reverse).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(reverse);
  expect(reverse).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Sunday 3.3 km" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(screen.getByText("+50 m")).toBeVisible();
  expect(fitBounds).not.toHaveBeenCalled();

  let started!: (result: { ok: true }) => void;
  startGround.mockReturnValue(
    new Promise((resolve) => {
      started = resolve;
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Follow" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /On foot/ }));
  expect(startGround.mock.calls[0]?.[0]).toMatchObject({ destinationWaypoints: [[9, 50]] });
  // The guidance already has its direction.
  expect(reverse).toBeDisabled();
  await act(async () => started({ ok: true }));
  expect(reverse).toBeEnabled();

  await userEvent.click(screen.getByRole("button", { name: "Directions to the start" }));
  expect(useDirectionsStore.getState().waypoints[1]).toMatchObject({ coords: [9, 50.03] });
});

it("takes the tracks of a new file as they are", async () => {
  show(track("", 8, [100, 200]));
  render(<ImportedFileContent />);
  await userEvent.click(screen.getByRole("button", { name: "Reverse direction" }));
  expect(useImportedGeometryStore.getState().reversed.size).toBe(1);
  await userEvent.click(screen.getByRole("button", { name: "Reverse direction" }));
  expect(useImportedGeometryStore.getState().reversed.size).toBe(0);
  await userEvent.click(screen.getByRole("button", { name: "Reverse direction" }));
  act(() => show(track("", 9, [100, 200])));
  expect(useImportedGeometryStore.getState().reversed.size).toBe(0);
});

it("does not offer to follow parts that lie far apart", () => {
  const { geometry: first } = track("", 8, [100, 200]) as GeoJSON.Feature<GeoJSON.LineString>;
  const { geometry: second } = track("", 9, [100, 200]) as GeoJSON.Feature<GeoJSON.LineString>;
  const coordinates = [first.coordinates, second.coordinates];
  show({ type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates } });
  render(<ImportedFileContent />);
  expect(screen.getByRole("button", { name: "Directions to the start" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Follow" })).toBeNull();
});

it("says that a track could not be started", async () => {
  startGround.mockResolvedValue({ ok: false, code: "unavailable" });
  show(track("", 8, [100, 200]));
  render(<ImportedFileContent />);
  await userEvent.click(screen.getByRole("button", { name: "Follow" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /By bike/ }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.getByRole("button", { name: "Follow" })).toBeEnabled();
});

it("does not offer it in an app that would leave the track for a new route", () => {
  Object.assign(app, { isInstalledShell: true, handshake: { capabilities: {} } });
  show(track("", 8, [100, 200]));
  const { unmount } = render(<ImportedFileContent />);
  expect(screen.queryByRole("button", { name: "Follow" })).toBeNull();
  unmount();
  app.handshake = { capabilities: { followsTracks: true } };
  render(<ImportedFileContent />);
  expect(screen.getByRole("button", { name: "Follow" })).toBeVisible();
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
