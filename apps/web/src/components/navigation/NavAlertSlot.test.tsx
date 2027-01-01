import { type Route, useNavigationStore } from "@openmapx/core";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { moveTrip, showGroundTrip } from "@/test/trips";

vi.mock("./AlertWidget", () => ({
  AlertWidget: ({ alert }: { alert: { id: string } }) => <div role="alert">{alert.id}</div>,
}));

import { NavAlertSlot } from "./NavAlertSlot";

const NOW = Date.parse("2026-09-11T12:00:00Z");
const route = { mode: "driving", distance: 9_000, geometry: [] } as unknown as Route;
const alert = (id: string, type: string) =>
  ({ id, type, distanceMeters: 300, warn: true }) as never;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  act(() => useNavigationStore.getState().clearTrip());
  vi.useRealTimers();
});

it("takes an incident off the screen at its deadline, with no new position or answer", () => {
  render(<NavAlertSlot />);
  const routeIncidents = [{ id: "closure", expiresAtMs: NOW + 5_000 }] as never;
  act(() => showGroundTrip(route, { routeIncidents }));
  act(() => moveTrip({ activeAlert: alert("closure", "traffic_incident") }));
  act(() => vi.advanceTimersByTime(4_999));
  expect(screen.getByRole("alert")).toHaveTextContent("closure");
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps an alert that states no deadline", () => {
  render(<NavAlertSlot />);
  act(() => showGroundTrip(route, { routeIncidents: [{ id: "open" }] as never }));
  act(() => moveTrip({ activeAlert: alert("open", "traffic_incident") }));
  act(() => vi.advanceTimersByTime(600_000));
  expect(screen.getByRole("alert")).toHaveTextContent("open");
  act(() => moveTrip({ activeAlert: alert("camera", "speed_camera") }));
  expect(screen.getByRole("alert")).toHaveTextContent("camera");
});
