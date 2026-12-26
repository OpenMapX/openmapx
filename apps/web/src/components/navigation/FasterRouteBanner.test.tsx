import { type Route, useNavigationStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TripCommands } from "@/lib/navigation/trip/tripCommands";
import { showGroundTrip, TEST_TRIP } from "@/test/trips";

const request = vi.fn();
const commands = new TripCommands({ request }, () => ({ sessionId: TEST_TRIP, revision: 1 }));
vi.mock("@/lib/mobile/MobileRuntimeProvider", () => ({
  useMobileRuntimeContext: () => ({ commands }),
}));

import { FasterRouteBanner } from "./FasterRouteBanner";

const routeOf = (summary: string): Route => ({
  distance: 1000,
  duration: 2700,
  geometry: [
    [0, 0],
    [0.01, 0],
  ],
  legs: [],
  steps: [],
  mode: "driving",
  summary,
});
const followed = routeOf("via A46");

const offer = (acceptAtMs?: number) =>
  showGroundTrip(followed, {
    routeOffer: { offerId: "offer-1", route: routeOf("via A61"), savedSeconds: 720, acceptAtMs },
  });

const renderBanner = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <FasterRouteBanner />
    </NextIntlClientProvider>,
  );
const banner = () => screen.getByTestId("faster-route-banner");

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  request.mockReset().mockResolvedValue({ type: "snapshot.update", payload: {} });
  showGroundTrip(followed);
});

afterEach(() => {
  vi.useRealTimers();
  useNavigationStore.getState().clearTrip();
});

describe("FasterRouteBanner", () => {
  it("renders nothing without an offer", () => {
    renderBanner();
    expect(screen.queryByTestId("faster-route-banner")).toBeNull();
  });

  it("names the route and what it saves", () => {
    offer();
    renderBanner();
    expect(banner().textContent).toContain("12 min");
    expect(within(banner()).getByText("via A61")).toBeInTheDocument();
  });

  it("counts down to the switch and leaves it to the trip", () => {
    vi.setSystemTime(1_800_000_000_000);
    offer(Date.now() + 10_000);
    renderBanner();
    expect(banner()).toHaveTextContent("Switching in 10s");
    act(() => vi.advanceTimersByTime(4_000));
    expect(banner()).toHaveTextContent("Switching in 6s");
    act(() => vi.advanceTimersByTime(11_000));
    expect(banner()).toHaveTextContent("Switching in 0s");
    expect(request).not.toHaveBeenCalled();
  });

  it("shows no countdown for an offer that waits for an answer", () => {
    offer();
    renderBanner();
    expect(banner()).not.toHaveTextContent("Switching in");
  });

  it.each(["accept", "dismiss"] as const)("sends the answer %s to the trip", async (answer) => {
    offer();
    renderBanner();
    fireEvent.click(screen.getByTestId(`faster-route-${answer}`));
    await act(async () => {});
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      "route.offer",
      { offerId: "offer-1", answer },
      { sessionId: TEST_TRIP },
    );
    // The page follows the new route once the trip says so.
    expect(useNavigationStore.getState().route).toBe(followed);
  });
});
