import { type Route, useNavigationStore, useSettingsStore } from "@openmapx/core";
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

const offer = (offerId = "offer-1", intent: "automatic" | "userSelected" = "automatic") =>
  showGroundTrip(followed, {
    routeSelectionIntent: intent,
    routeOffer: { offerId, route: routeOf("via A61"), savedSeconds: 720 },
  });
const answered = () => request.mock.calls.map(([, payload]) => payload);

const renderBanner = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <FasterRouteBanner />
    </NextIntlClientProvider>,
  );
const banner = () => screen.getByTestId("faster-route-banner");

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  request.mockReset().mockResolvedValue({ type: "session.updated", payload: {} });
  useSettingsStore.setState({ autoSwitchFasterRoutes: true });
  showGroundTrip(followed);
});

afterEach(() => {
  vi.useRealTimers();
  useSettingsStore.setState({ autoSwitchFasterRoutes: false });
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

  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it("takes the route by itself ten seconds after the driver could see it", async () => {
    offer();
    renderBanner();
    expect(banner()).toHaveTextContent("Switching in 10s");
    await wait(4_000);
    expect(banner()).toHaveTextContent("Switching in 6s");
    expect(request).not.toHaveBeenCalled();
    await wait(7_000);
    expect(answered()).toEqual([{ offerId: "offer-1", answer: "switch" }]);
    // The trip has not answered yet; asking again would not help.
    await wait(5_000);
    expect(request).toHaveBeenCalledOnce();
  });

  it("starts to count again for another offer, and stops with the banner", async () => {
    offer();
    const { unmount } = renderBanner();
    await wait(8_000);
    act(() => offer("offer-2"));
    expect(banner()).toHaveTextContent("Switching in 10s");
    await wait(8_000);
    expect(request).not.toHaveBeenCalled();
    unmount();
    await wait(20_000);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["the driver does not want that", false, "automatic" as const],
    ["the driver chose the present route", true, "userSelected" as const],
  ])("waits for an answer when %s", async (_why, autoSwitchFasterRoutes, intent) => {
    useSettingsStore.setState({ autoSwitchFasterRoutes });
    offer("offer-1", intent);
    renderBanner();
    expect(banner()).not.toHaveTextContent("Switching in");
    await wait(30_000);
    expect(request).not.toHaveBeenCalled();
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
