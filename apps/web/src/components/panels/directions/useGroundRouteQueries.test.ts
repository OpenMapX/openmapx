import { useDirectionsStore, useEvDirections, useSettingsStore } from "@openmapx/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useVehicles: () => ({ data: [] }),
  useDirections: vi.fn(() => ({})),
  useScheduledDirections: vi.fn(() => ({})),
  useEvDirections: vi.fn(() => ({})),
}));

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { useGroundRouteQueries } from "./useGroundRouteQueries";

const waypoint = (id: string, lng: number) => ({
  id,
  type: "waypoint" as const,
  label: id,
  coords: [lng, 50] as [number, number],
});

beforeEach(() => {
  vi.useFakeTimers();
  useSettingsStore.setState({ evVehicleId: "a-preset" });
  useDirectionsStore.setState({
    mode: "driving",
    isEvMode: true,
    waypoints: [waypoint("a", 0), waypoint("b", 5)],
    evAmbientTempC: null,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(useEvDirections).mockReset();
});

it("plans once for an outside temperature typed digit by digit", () => {
  renderHook(() => useGroundRouteQueries());
  const plannedFor = () => [
    ...new Set(vi.mocked(useEvDirections).mock.calls.map(([request]) => request?.ambientTempC)),
  ];
  expect(vi.mocked(useEvDirections)).toHaveBeenCalledWith(
    expect.objectContaining({ vehicleId: "a-preset" }),
  );
  // 1, 10 and 100 °F
  for (const celsius of [-17.2, -12.2, 37.8]) {
    act(() => useDirectionsStore.getState().setEvAmbientTempC(celsius));
    act(() => vi.advanceTimersByTime(200));
  }
  expect(plannedFor()).toEqual([undefined]);
  act(() => vi.advanceTimersByTime(500));
  expect(plannedFor()).toEqual([undefined, 37.8]);
});

it("offers no plan for the temperature before while another one is typed", () => {
  vi.mocked(useEvDirections).mockImplementation(
    (request) => ({ data: request?.ambientTempC }) as unknown as ReturnType<typeof useEvDirections>,
  );
  useDirectionsStore.setState({ evAmbientTempC: 20 });
  const { result } = renderHook(() => useGroundRouteQueries());
  expect(result.current.evQuery.data).toBe(20);
  act(() => useDirectionsStore.getState().setEvAmbientTempC(-5));
  expect(result.current.evQuery.data).toBeUndefined();
  act(() => vi.advanceTimersByTime(499));
  expect(result.current.evQuery.data).toBeUndefined();
  expect(result.current.evRequest).not.toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(result.current.evQuery.data).toBe(-5);
});
