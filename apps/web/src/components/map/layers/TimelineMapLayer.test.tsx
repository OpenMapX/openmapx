import type { PersonalTimelineDayV1, TimelineConnectionView } from "@openmapx/core";
import { PANEL, usePersonalTimelineStore, useSidebarStore } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { act, createFakeMap, type FakeMap, render } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

let fake: FakeMap;
const fitBounds = vi.fn();
const dayHook = vi.fn();
const connectionHook = vi.fn();

const session = { current: { data: { user: { id: "user-a" } }, isPending: false } };
const connection: TimelineConnectionView = {
  connected: true,
  connection: {
    mode: "external",
    publicOrigin: "https://dawarich.example.test",
    displayName: "Dawarich",
    upstreamEmail: null,
    timeZone: "Europe/Berlin",
    distanceUnit: "km",
    status: "connected",
    validatedAt: "2026-08-09T10:00:00.000Z",
    lastReadAt: null,
  },
  managed: { available: false, healthy: false, publicOrigin: null, reason: "disabled" },
};

function day(date = "2026-08-09", bounds: PersonalTimelineDayV1["bounds"] = [13, 52, 14, 53]) {
  return {
    version: 1,
    date,
    timeZone: "Europe/Berlin",
    distanceUnit: "km",
    summary: { totalDistance: 2, placesVisited: 1, movingMinutes: 20, stationaryMinutes: 30 },
    bounds,
    entries: [],
    map: {
      tracks: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { id: "journey-1" },
            geometry: {
              type: "LineString",
              coordinates: [
                [13.2, 52.4],
                [13.5, 52.6],
              ],
            },
          },
        ],
      },
      visits: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { id: "visit-1" },
            geometry: { type: "Point", coordinates: [13.4, 52.5] },
          },
        ],
      },
    },
    capabilities: { trackGeometry: true, elevation: false },
    warnings: [],
  } satisfies PersonalTimelineDayV1;
}

const queryState = {
  connection: { data: connection },
  day: { data: day(), isSuccess: true, error: null as Error | null },
};

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useSession: () => session.current,
    useTimelineConnection: (...args: unknown[]) => {
      connectionHook(...args);
      return queryState.connection;
    },
    usePersonalTimelineDay: (...args: unknown[]) => {
      dayHook(...args);
      return queryState.day;
    },
  };
});

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: fake.map },
    mapReady: true,
    styleVersion: 0,
    fitBounds,
  }),
}));

import { TimelinePanelContent } from "@/components/panels/timeline/TimelinePanelContent";
import {
  PERSONAL_TIMELINE_TRACKS_LAYER_ID,
  PERSONAL_TIMELINE_TRACKS_SOURCE_ID,
  PERSONAL_TIMELINE_VISITS_LAYER_ID,
  PERSONAL_TIMELINE_VISITS_SOURCE_ID,
  TimelineMapLayer,
} from "./TimelineMapLayer";

function openTimeline(date = "2026-08-09") {
  usePersonalTimelineStore.getState().setSelectedDate(date);
  useSidebarStore.getState().openSidebar(PANEL.TIMELINE);
}

beforeEach(() => {
  fake = createFakeMap({ baseLayers: [{ id: "place-labels", type: "symbol" }] });
  fitBounds.mockClear();
  dayHook.mockClear();
  connectionHook.mockClear();
  session.current = { data: { user: { id: "user-a" } }, isPending: false };
  queryState.connection = { data: connection };
  queryState.day = { data: day(), isSuccess: true, error: null };
  usePersonalTimelineStore.getState().resetForSession();
  useSidebarStore.getState().closeAll();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("TimelineMapLayer", () => {
  it("does not query or register resources while the timeline panel is inactive", () => {
    render(<TimelineMapLayer />);

    expect(connectionHook).not.toHaveBeenCalled();
    expect(dayHook).not.toHaveBeenCalled();
    expect(fake.state.sources.size).toBe(0);
  });

  it("queries the owner/date and draws both normalized sources while active", () => {
    openTimeline();
    act(() => usePersonalTimelineStore.getState().selectEntry("journey-1"));
    render(<TimelineMapLayer />);

    expect(connectionHook).toHaveBeenCalledWith("user-a");
    expect(dayHook).toHaveBeenCalledWith("user-a", "2026-08-09", "Europe/Berlin", true);
    expect(fake.state.sources.get(PERSONAL_TIMELINE_TRACKS_SOURCE_ID)?.data).toEqual(
      queryState.day.data.map.tracks,
    );
    expect(fake.state.sources.get(PERSONAL_TIMELINE_VISITS_SOURCE_ID)?.data).toEqual(
      queryState.day.data.map.visits,
    );
    expect(fake.state.layers.has(PERSONAL_TIMELINE_TRACKS_LAYER_ID)).toBe(true);
    expect(fake.state.layers.has(PERSONAL_TIMELINE_VISITS_LAYER_ID)).toBe(true);
    const order = fake.map.getLayersOrder();
    expect(order.indexOf(PERSONAL_TIMELINE_TRACKS_LAYER_ID)).toBeLessThan(
      order.indexOf(PERSONAL_TIMELINE_VISITS_LAYER_ID),
    );
    expect(order.indexOf(PERSONAL_TIMELINE_VISITS_LAYER_ID)).toBeLessThan(
      order.indexOf("place-labels"),
    );
    expect(fake.state.paint.get(PERSONAL_TIMELINE_TRACKS_LAYER_ID)?.["line-width"]).toEqual([
      "case",
      ["==", ["get", "id"], "journey-1"],
      6,
      3,
    ]);
    expect(fake.state.paint.get(PERSONAL_TIMELINE_VISITS_LAYER_ID)?.["circle-radius"]).toEqual([
      "case",
      ["==", ["get", "id"], "journey-1"],
      10,
      6,
    ]);
    act(() => usePersonalTimelineStore.getState().selectEntry("visit-1"));
    expect(fake.state.paint.get(PERSONAL_TIMELINE_VISITS_LAYER_ID)?.["circle-radius"]).toEqual([
      "case",
      ["==", ["get", "id"], "visit-1"],
      10,
      6,
    ]);
  });

  it("draws today in the connection's time zone until a day is chosen", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-08T23:00:00.000Z"));
    useSidebarStore.getState().openSidebar(PANEL.TIMELINE);
    render(<TimelineMapLayer />);

    expect(dayHook).toHaveBeenLastCalledWith("user-a", "2026-08-09", "Europe/Berlin", true);
    expect(fake.state.sources.has(PERSONAL_TIMELINE_VISITS_SOURCE_ID)).toBe(true);
  });

  it("turns to the next day together with the panel", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-09T21:59:50.000Z"));
    useSidebarStore.getState().openSidebar(PANEL.TIMELINE);
    render(<TimelineMapLayer />);
    const panel = render(<TimelinePanelContent />);
    const inPanel = panel.getByLabelText("timeline.datePicker");
    expect(inPanel).toHaveValue("2026-08-09");
    fitBounds.mockClear();

    // Midnight in Berlin passes, and only the panel renders again.
    vi.setSystemTime(new Date("2026-08-09T22:00:05.000Z"));
    queryState.day = { ...queryState.day, data: day("2026-08-10", [10, 40, 12, 42]) };
    panel.rerender(<TimelinePanelContent />);
    expect(inPanel).toHaveValue("2026-08-09");
    expect(fitBounds).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(30_000));
    expect(inPanel).toHaveValue("2026-08-10");
    expect(fitBounds.mock.lastCall?.[0]).toEqual([
      [10, 40],
      [12, 42],
    ]);
  });

  it("does not call the day hook until an active readable connection exists", () => {
    queryState.connection = {
      data: {
        connected: false,
        connection: null,
        managed: { available: false, healthy: false, publicOrigin: null, reason: "disabled" },
      },
    };
    openTimeline();
    render(<TimelineMapLayer />);

    expect(connectionHook).toHaveBeenCalledWith("user-a");
    expect(dayHook).not.toHaveBeenCalled();
    expect(fake.state.sources.size).toBe(0);
  });

  it("does not fetch or register geometry for a future date in the connection timezone", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-09T10:00:00.000Z"));
    openTimeline("2026-08-10");
    render(<TimelineMapLayer />);

    expect(connectionHook).toHaveBeenCalledWith("user-a");
    expect(dayHook).toHaveBeenLastCalledWith("user-a", "2026-08-10", "Europe/Berlin", false);
    expect(fake.state.sources.size).toBe(0);
    expect(fake.state.layers.size).toBe(1);
    expect(fake.state.handlers.get("click")?.size ?? 0).toBe(0);
  });

  it("fits each successful date once and does not refit for entry selection or rerenders", () => {
    openTimeline();
    const view = render(<TimelineMapLayer />);

    expect(fitBounds).toHaveBeenCalledTimes(1);
    expect(fitBounds).toHaveBeenLastCalledWith(
      [
        [13, 52],
        [14, 53],
      ],
      80,
      { maxZoom: 16 },
    );

    act(() => usePersonalTimelineStore.getState().selectEntry("journey-1"));
    view.rerender(<TimelineMapLayer />);
    expect(fitBounds).toHaveBeenCalledTimes(1);

    queryState.day = {
      data: day("2026-08-08", [10, 40, 12, 42]),
      isSuccess: true,
      error: null,
    };
    act(() => usePersonalTimelineStore.getState().setSelectedDate("2026-08-08"));
    expect(fitBounds).toHaveBeenCalledTimes(2);
  });

  it("selects an entry from a timeline click, keeps it from the plain map, and shows a pointer", async () => {
    openTimeline();
    render(<TimelineMapLayer />);
    const at = { point: { x: 4, y: 4 }, originalEvent: new MouseEvent("click") };

    // Registered with the overlay arbiter, which the plain-map click handler consults.
    expect(INTERACTIVE_LAYER_IDS.has(PERSONAL_TIMELINE_TRACKS_LAYER_ID)).toBe(true);
    expect(INTERACTIVE_LAYER_IDS.has(PERSONAL_TIMELINE_VISITS_LAYER_ID)).toBe(true);

    act(() => fake.emit("click", at));
    expect(usePersonalTimelineStore.getState().selectedEntryId).toBeNull();

    fake.setRenderedFeatures(PERSONAL_TIMELINE_VISITS_LAYER_ID, [
      { properties: { id: "visit-1" } } as never,
    ]);
    act(() => fake.emit("click", at));
    expect(usePersonalTimelineStore.getState().selectedEntryId).toBe("visit-1");

    act(() => fake.emit("mousemove", at));
    expect(fake.map.getCanvas().style.cursor).toBe("pointer");
    fake.setRenderedFeatures(PERSONAL_TIMELINE_VISITS_LAYER_ID, []);
    act(() => fake.emit("mousemove", at));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(fake.map.getCanvas().style.cursor).toBe("");
  });

  it("removes the day from the map when reading it again fails", () => {
    openTimeline();
    const view = render(<TimelineMapLayer />);
    expect(fake.state.sources.has(PERSONAL_TIMELINE_VISITS_SOURCE_ID)).toBe(true);

    queryState.day = { ...queryState.day, isSuccess: false, error: new Error("unavailable") };
    view.rerender(<TimelineMapLayer />);
    expect(fake.state.sources.has(PERSONAL_TIMELINE_TRACKS_SOURCE_ID)).toBe(false);
    expect(fake.state.sources.has(PERSONAL_TIMELINE_VISITS_SOURCE_ID)).toBe(false);
  });

  it("removes all sources, layers, handlers, cursor and selection when the panel closes", () => {
    openTimeline();
    act(() => usePersonalTimelineStore.getState().selectEntry("visit-1"));
    render(<TimelineMapLayer />);
    const at = { point: { x: 4, y: 4 }, originalEvent: new MouseEvent("mousemove") };
    fake.setRenderedFeatures(PERSONAL_TIMELINE_VISITS_LAYER_ID, [
      { properties: { id: "visit-1" } } as never,
    ]);
    act(() => fake.emit("mousemove", at));
    expect(fake.map.getCanvas().style.cursor).toBe("pointer");

    act(() => useSidebarStore.getState().closeAll());

    expect(fake.state.sources.has(PERSONAL_TIMELINE_TRACKS_SOURCE_ID)).toBe(false);
    expect(fake.state.sources.has(PERSONAL_TIMELINE_VISITS_SOURCE_ID)).toBe(false);
    expect(fake.state.layers.has(PERSONAL_TIMELINE_TRACKS_LAYER_ID)).toBe(false);
    expect(fake.state.layers.has(PERSONAL_TIMELINE_VISITS_LAYER_ID)).toBe(false);
    expect(fake.map.getCanvas().style.cursor).toBe("");
    expect(usePersonalTimelineStore.getState().selectedEntryId).toBeNull();
    expect(INTERACTIVE_LAYER_IDS.has(PERSONAL_TIMELINE_TRACKS_LAYER_ID)).toBe(false);
    expect(INTERACTIVE_LAYER_IDS.has(PERSONAL_TIMELINE_VISITS_LAYER_ID)).toBe(false);
    expect(fake.state.handlers.get("click")?.size ?? 0).toBe(0);
  });
});
