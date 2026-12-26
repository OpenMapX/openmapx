import {
  API_ENDPOINTS,
  apiClient,
  PANEL,
  PERSONAL_TIMELINE_QUERY_KEY,
  type PersonalTimelineDayV1,
  type TimelineConnectionView,
  usePersonalTimelineStore,
  useSidebarStore,
} from "@openmapx/core";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createFakeMap,
  createQueryWrapper,
  createTestQueryClient,
  render,
  waitFor,
} from "@/test";

const session = { current: { data: null as unknown, isPending: false } };
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return { ...actual, useSession: () => session.current };
});

const fake = createFakeMap();
const fitBounds = vi.fn();
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: { current: fake.map }, mapReady: true, styleVersion: 0, fitBounds }),
}));

import {
  PERSONAL_TIMELINE_VISITS_SOURCE_ID,
  TimelineMapLayer,
} from "@/components/map/layers/TimelineMapLayer";
import { PersonalTimelineSessionGuard } from "./PersonalTimelineSessionGuard";

afterEach(() => {
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
  session.current = { data: null, isPending: false };
  act(() => {
    usePersonalTimelineStore.getState().resetForSession();
    useSidebarStore.getState().closeAll();
  });
});

function seedPrivateState() {
  const client = createTestQueryClient();
  client.setQueryData([...PERSONAL_TIMELINE_QUERY_KEY, "user-a", "connection"], {
    connected: true,
  });
  client.setQueryData([...PERSONAL_TIMELINE_QUERY_KEY, "user-a", "day", "2026-08-09"], {
    entries: [{ id: "private-a" }],
  });
  usePersonalTimelineStore.getState().setSelectedDate("2026-08-09");
  usePersonalTimelineStore.getState().selectEntry("private-a");
  return client;
}

describe("PersonalTimelineSessionGuard", () => {
  it("purges all timeline cache and UI state on logout", () => {
    const client = seedPrivateState();
    session.current = { data: { user: { id: "user-a" } }, isPending: false };
    const { rerender } = render(<PersonalTimelineSessionGuard />, {
      wrapper: createQueryWrapper(client),
    });

    session.current = { data: null, isPending: false };
    rerender(<PersonalTimelineSessionGuard />);

    expect(client.getQueriesData({ queryKey: PERSONAL_TIMELINE_QUERY_KEY })).toEqual([]);
    expect(usePersonalTimelineStore.getState()).toMatchObject({
      selectedDate: null,
      selectedEntryId: null,
    });
  });

  it("purges timeline data on account identity replacement", () => {
    const client = seedPrivateState();
    session.current = { data: { user: { id: "user-a" } }, isPending: false };
    const { rerender } = render(<PersonalTimelineSessionGuard />, {
      wrapper: createQueryWrapper(client),
    });

    session.current = { data: { user: { id: "user-b" } }, isPending: false };
    rerender(<PersonalTimelineSessionGuard />);

    expect(client.getQueriesData({ queryKey: PERSONAL_TIMELINE_QUERY_KEY })).toEqual([]);
    expect(usePersonalTimelineStore.getState()).toMatchObject({
      selectedDate: null,
      selectedEntryId: null,
    });
  });

  it("does not purge a same-user rerender", () => {
    const client = seedPrivateState();
    session.current = { data: { user: { id: "user-a" } }, isPending: false };
    const { rerender } = render(<PersonalTimelineSessionGuard />, {
      wrapper: createQueryWrapper(client),
    });

    rerender(<PersonalTimelineSessionGuard />);

    expect(client.getQueriesData({ queryKey: PERSONAL_TIMELINE_QUERY_KEY })).toHaveLength(2);
    expect(usePersonalTimelineStore.getState().selectedEntryId).toBe("private-a");
  });

  it("waits through initial pending and preserves the resolved user's first data", () => {
    const client = seedPrivateState();
    session.current = { data: null, isPending: true };
    const { rerender } = render(<PersonalTimelineSessionGuard />, {
      wrapper: createQueryWrapper(client),
    });

    session.current = { data: { user: { id: "user-a" } }, isPending: false };
    rerender(<PersonalTimelineSessionGuard />);

    expect(client.getQueriesData({ queryKey: PERSONAL_TIMELINE_QUERY_KEY })).toHaveLength(2);
    expect(usePersonalTimelineStore.getState()).toMatchObject({
      selectedDate: "2026-08-09",
      selectedEntryId: "private-a",
    });
  });

  it("purges a paused user-A mutation before user B comes online", async () => {
    const client = seedPrivateState();
    const request = vi.fn().mockResolvedValue({ connected: true });
    onlineManager.setOnline(false);
    const queued = client.getMutationCache().build(client, {
      mutationKey: [...PERSONAL_TIMELINE_QUERY_KEY, "user-a", "connect"],
      mutationFn: async (variables) => {
        request(variables);
        return { connected: true };
      },
    });
    void queued.execute({ mode: "managed", apiKey: "private-a-key" });
    await waitFor(() => expect(queued.state.isPaused).toBe(true));
    session.current = { data: { user: { id: "user-a" } }, isPending: false };
    const { rerender } = render(<PersonalTimelineSessionGuard />, {
      wrapper: createQueryWrapper(client),
    });

    session.current = { data: { user: { id: "user-b" } }, isPending: false };
    rerender(<PersonalTimelineSessionGuard />);
    onlineManager.setOnline(true);
    await client.resumePausedMutations();

    expect(
      client.getMutationCache().findAll({ mutationKey: PERSONAL_TIMELINE_QUERY_KEY, exact: false }),
    ).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the days read while the timeline is open and none after it closes", async () => {
    const connection: TimelineConnectionView = {
      connected: true,
      connection: {
        mode: "external",
        publicOrigin: "https://dawarich.example.test",
        displayName: "Dawarich",
        upstreamEmail: null,
        timeZone: "Etc/UTC",
        distanceUnit: "km",
        status: "connected",
        validatedAt: "2026-08-09T10:00:00.000Z",
        lastReadAt: null,
      },
      managed: { available: false, healthy: false, publicOrigin: null, reason: "disabled" },
    };
    const day = (date: string): PersonalTimelineDayV1 => ({
      version: 1,
      date,
      timeZone: "Etc/UTC",
      distanceUnit: "km",
      summary: { totalDistance: 0, placesVisited: 1, movingMinutes: 0, stationaryMinutes: 30 },
      bounds: [13.4, 52.5, 13.4, 52.5],
      entries: [],
      map: {
        tracks: { type: "FeatureCollection", features: [] },
        visits: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { id: `visit-${date}` },
              geometry: { type: "Point", coordinates: [13.4, 52.5] },
            },
          ],
        },
      },
      capabilities: { trackGeometry: true, elevation: false },
      warnings: [],
    });
    const get = vi
      .spyOn(apiClient, "get")
      .mockImplementation(async (url) =>
        url === API_ENDPOINTS.timelineConnection ? connection : day(url.slice(-10)),
      );
    const choose = (date: string) =>
      act(() => usePersonalTimelineStore.getState().setSelectedDate(date));
    const shown = () => fake.state.sources.get(PERSONAL_TIMELINE_VISITS_SOURCE_ID)?.data;

    session.current = { data: { user: { id: "user-a" } }, isPending: false };
    render(
      <>
        <PersonalTimelineSessionGuard />
        <TimelineMapLayer />
      </>,
      { wrapper: createQueryWrapper(createTestQueryClient()) },
    );
    act(() => useSidebarStore.getState().openSidebar(PANEL.TIMELINE));
    choose("2026-08-08");
    await waitFor(() => expect(shown()).toEqual(day("2026-08-08").map.visits));
    choose("2026-08-09");
    await waitFor(() => expect(shown()).toEqual(day("2026-08-09").map.visits));
    get.mockClear();
    choose("2026-08-08");
    expect(shown()).toEqual(day("2026-08-08").map.visits);
    expect(get).not.toHaveBeenCalled();

    // Whatever is shown from here on, no new answer has arrived.
    get.mockReturnValue(new Promise(() => {}));
    fitBounds.mockClear();
    act(() => useSidebarStore.getState().closeAll());
    act(() => useSidebarStore.getState().openSidebar(PANEL.TIMELINE));
    for (const date of ["2026-08-08", "2026-08-09"]) {
      choose(date);
      const url = `${API_ENDPOINTS.timelineDay}/${date}`;
      await waitFor(() => expect(get.mock.calls.map(([called]) => called)).toContain(url));
      expect(shown()).toBeUndefined();
    }
    expect(fitBounds).not.toHaveBeenCalled();
  });
});
