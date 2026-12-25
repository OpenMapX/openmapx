// @vitest-environment jsdom

import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import type { Route } from "@openmapx/provider-kit/routing";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { useNavIncidents } from "./useNavIncidents";

// A straight ~444 m route at the equator.
const geometry: [number, number][] = [
  [0, 0],
  [0.004, 0],
];
const route = {
  distance: 444,
  duration: 60,
  geometry,
  legs: [],
  mode: "driving",
  steps: [{ instruction: "Head east", distance: 444, duration: 60, coordinates: geometry }],
} as unknown as Route;

const fetchRoadConditionsWithStatus = vi.fn();
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    fetchRoadConditionsWithStatus: (...a: unknown[]) => fetchRoadConditionsWithStatus(...a),
  };
});

function startNav(r: Route = route) {
  useNavigationStore
    .getState()
    .startGroundNavigation(r, "driving", [nth(geometry, 0), nth(geometry, 1)]);
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useNavIncidents — fetch-gate matrix", () => {
  beforeEach(() => {
    fetchRoadConditionsWithStatus.mockReset();
    fetchRoadConditionsWithStatus.mockResolvedValue({ ok: true, events: [] });
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: false });
  });

  afterEach(() => {
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: false });
  });

  it("fetches when incidentAlerts OFF, avoidIncidents ON", async () => {
    useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: true });
    startNav();
    renderHook(() => useNavIncidents());
    await flush();
    expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(1);
  });

  describe("in the installed app", () => {
    const showSnapshot = (revision: number, sent: Route = route, fingerprint = "followed") =>
      act(() => {
        useNavigationStore.getState().applyNativeFullSnapshot({
          sessionId: "trip",
          revision,
          fingerprint,
          kind: "ground",
          status: "navigating",
          route: sent,
        });
      });

    afterEach(() => {
      useNavigationStore.getState().clearNativeReadModel();
      useNavigationStore.setState({ navigationAuthority: "browser" });
    });

    it("warns, but does not ask for closures alone", async () => {
      showSnapshot(1);
      useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: true });
      renderHook(() => useNavIncidents());
      await flush();
      expect(fetchRoadConditionsWithStatus).not.toHaveBeenCalled();
      act(() => useSettingsStore.setState({ incidentAlerts: true }));
      await flush();
      expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(1);
    });

    it("keeps the answer while the same road is sent again, not for another one", async () => {
      showSnapshot(1);
      const { result } = renderHook(() => useNavIncidents());
      await flush();
      expect(result.current.status).toBe("fresh");

      fetchRoadConditionsWithStatus.mockReturnValue(new Promise(() => {}));
      showSnapshot(2, structuredClone(route));
      expect(result.current.status).toBe("fresh");
      expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(1);

      showSnapshot(3, structuredClone(route), "replaced");
      expect(result.current.status).toBe("loading");
      expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(2);
    });
  });

  it("returns status=disabled and no incidents when both settings are OFF", async () => {
    useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false });
    startNav();
    const { result } = renderHook(() => useNavIncidents());
    await flush();
    expect(fetchRoadConditionsWithStatus).not.toHaveBeenCalled();
    expect(result.current.status).toBe("disabled");
    expect(result.current.incidents.length).toBe(0);
  });

  it("is inactive without a live ground-navigation route (idle)", async () => {
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: true });
    const { result } = renderHook(() => useNavIncidents());
    await flush();
    expect(fetchRoadConditionsWithStatus).not.toHaveBeenCalled();
    expect(result.current.status).toBe("disabled");
  });

  it("is inactive once navigation has arrived", async () => {
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: true });
    startNav();
    const { result, rerender } = renderHook(() => useNavIncidents());
    await flush();
    fetchRoadConditionsWithStatus.mockClear();
    act(() => useNavigationStore.getState().completeArrival());
    rerender();
    await flush();
    expect(fetchRoadConditionsWithStatus).not.toHaveBeenCalled();
    expect(result.current.status).toBe("disabled");
  });
});

describe("useNavIncidents — an instance without a source", () => {
  afterEach(() => useNavigationStore.getState().stopNavigation());

  it("reports no failure of live data, unlike a source that did not answer", async () => {
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: false });
    const liveDataUnavailable = async (answer: object) => {
      fetchRoadConditionsWithStatus.mockReset().mockResolvedValue(answer);
      startNav();
      const { result, unmount } = renderHook(() => useNavIncidents());
      await flush();
      expect(result.current.status).not.toBe("fresh");
      unmount();
      return useNavigationStore.getState().liveDataUnavailable;
    };
    expect(await liveDataUnavailable({ ok: false, events: [], noSource: true })).toBe(false);
    expect(await liveDataUnavailable({ ok: false, events: [] })).toBe(true);
  });
});

describe("useNavIncidents — truthful status", () => {
  beforeEach(() => {
    fetchRoadConditionsWithStatus.mockReset();
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: false });
  });

  afterEach(() => {
    useNavigationStore.getState().stopNavigation();
    useSettingsStore.setState({ incidentAlerts: true, avoidIncidents: false });
  });

  it("reports fresh with successfulRevision=1 after the first successful fetch", async () => {
    fetchRoadConditionsWithStatus.mockResolvedValue({ ok: true, events: [] });
    startNav();
    const { result } = renderHook(() => useNavIncidents());
    await flush();
    expect(fetchRoadConditionsWithStatus).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("fresh");
    expect(result.current.successfulRevision).toBe(1);
    expect(result.current.routeIdentity).toBe(route);
  });

  it.each(["partial", "truncated"])("does not arm a baseline from a %s response", async (flag) => {
    fetchRoadConditionsWithStatus.mockResolvedValue({ ok: true, events: [], [flag]: true });
    startNav();
    const { result } = renderHook(() => useNavIncidents());
    await flush();
    expect(fetchRoadConditionsWithStatus).toHaveBeenCalled();
    expect(result.current.status).not.toBe("fresh");
    expect(result.current.successfulRevision).toBe(0);
  });
  it("never reports fresh when the only response so far failed", async () => {
    fetchRoadConditionsWithStatus.mockResolvedValue({ ok: false, events: [] });
    startNav();
    const { result } = renderHook(() => useNavIncidents());
    await flush();
    expect(result.current.status).not.toBe("fresh");
    expect(result.current.successfulRevision).toBe(0);
    expect(result.current.incidents).toEqual([]);
  });

  it("stops counting a failed lookup once incidents are no longer asked for", async () => {
    fetchRoadConditionsWithStatus.mockResolvedValue({ ok: false, events: [] });
    startNav();
    renderHook(() => useNavIncidents());
    await flush();
    expect(useNavigationStore.getState().liveDataUnavailable).toBe(true);

    act(() => useSettingsStore.setState({ incidentAlerts: false, avoidIncidents: false }));
    await flush();
    expect(useNavigationStore.getState().liveDataUnavailable).toBe(false);
  });

  it("reports offline and never fresh while connectivity is offline", async () => {
    fetchRoadConditionsWithStatus.mockResolvedValue({ ok: true, events: [] });
    startNav();
    useNavigationStore.getState().setConnectivity("offline");
    const { result } = renderHook(() => useNavIncidents());
    await flush();
    expect(result.current.status).toBe("offline");
    expect(fetchRoadConditionsWithStatus).not.toHaveBeenCalled();
  });
});
