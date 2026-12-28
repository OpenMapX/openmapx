import type { Route } from "@openmapx/core";
import { useNavigationStore } from "@openmapx/core";
import { beforeEach, expect, it, vi } from "vitest";
import { act, renderHook } from "@/test";
import { moveTrip, showGroundTrip } from "@/test/trips";

const haptics = vi.hoisted(() => ({ warn: vi.fn(), success: vi.fn() }));
vi.mock("../../haptics", () => ({ haptics }));

import { useTripHaptics } from "./useTripHaptics";

const route = { mode: "driving", distance: 1, geometry: [] } as unknown as Route;
const alert = (id: string, type: string) => ({ activeAlert: { id, type } as never });

beforeEach(() => {
  useNavigationStore.getState().clearTrip();
  haptics.warn.mockClear();
  haptics.success.mockClear();
  showGroundTrip(route);
  renderHook(() => useTripHaptics());
});

it("buzzes once for each new alert, but not for one that is only shown", () => {
  act(() => moveTrip(alert("camera-1", "speed_camera")));
  act(() => moveTrip(alert("camera-1", "speed_camera")));
  expect(haptics.warn).toHaveBeenCalledTimes(1);
  act(() => moveTrip(alert("camera-2", "speed_camera")));
  expect(haptics.warn).toHaveBeenCalledTimes(2);
  act(() => moveTrip(alert("crossing-1", "pedestrian_crossing")));
  act(() => moveTrip({ activeAlert: null }));
  expect(haptics.warn).toHaveBeenCalledTimes(2);
});

it("buzzes for a new route, an offer and the arrival", () => {
  act(() => moveTrip({ status: "rerouting" }));
  act(() => moveTrip({ status: "navigating" }));
  expect(haptics.warn).toHaveBeenCalledTimes(1);
  const routeOffer = { offerId: "o1", route, savedSeconds: 120 };
  act(() => showGroundTrip(route, { routeOffer }));
  act(() => showGroundTrip(route, { routeOffer: { ...routeOffer } }));
  expect(haptics.warn).toHaveBeenCalledTimes(2);
  act(() => moveTrip({ status: "arrived" }));
  expect(haptics.success).toHaveBeenCalledTimes(1);
});
