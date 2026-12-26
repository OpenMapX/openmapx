import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FasterRouteBanner } from "./FasterRouteBanner";

const speak = vi.fn();
vi.mock("@/lib/navigation/useNavigationVoice", () => ({
  useNavigationVoice: () => speak,
}));

const routeOf = (summary: string) => ({
  distance: 1000,
  duration: 2700,
  geometry: [
    [0, 0],
    [0.01, 0],
  ] as [number, number][],
  legs: [],
  steps: [],
  mode: "driving" as const,
  summary,
});

const renderBanner = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <FasterRouteBanner />
    </NextIntlClientProvider>,
  );

const propose = () =>
  useNavigationStore.getState().proposeFasterRoute({
    route: routeOf("via A61"),
    alternatives: [],
    savedSeconds: 720,
    proposedAtMs: Date.now(),
  });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  speak.mockReset();
  useSettingsStore.setState({ fasterRoutes: true, autoSwitchFasterRoutes: false });
  useNavigationStore.getState().stopNavigation();
  useNavigationStore.getState().startGroundNavigation(routeOf("via A46"), "driving", [
    [0, 0],
    [0.01, 0],
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  useNavigationStore.getState().stopNavigation();
});

describe("FasterRouteBanner", () => {
  it("renders nothing with no proposal", () => {
    renderBanner();
    expect(screen.queryByTestId("faster-route-banner")).toBeNull();
  });

  it("announces once, not on every render", () => {
    propose();
    const { rerender } = renderBanner();
    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
        <FasterRouteBanner />
      </NextIntlClientProvider>,
    );
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it("auto-accepts after ten seconds", () => {
    useSettingsStore.setState({ autoSwitchFasterRoutes: true });
    propose();
    renderBanner();
    act(() => {
      vi.advanceTimersByTime(10_100);
    });
    expect(useNavigationStore.getState().route?.summary).toBe("via A61");
    expect(useNavigationStore.getState().fasterRoute).toBeNull();
  });

  it("does not auto-accept when automatic switching is off", () => {
    propose();
    renderBanner();
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(useNavigationStore.getState().route?.summary).toBe("via A46");
    expect(useNavigationStore.getState().fasterRoute).not.toBeNull();
  });

  it("never auto-accepts a manually selected route", () => {
    useSettingsStore.setState({ autoSwitchFasterRoutes: true });
    useNavigationStore.setState({ routeSelectionIntent: "userSelected" });
    propose();
    renderBanner();
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(useNavigationStore.getState().route?.summary).toBe("via A46");
    expect(useNavigationStore.getState().fasterRoute).not.toBeNull();
  });

  it("dismissing cancels the auto-accept", () => {
    useSettingsStore.setState({ autoSwitchFasterRoutes: true });
    propose();
    renderBanner();
    act(() => {
      screen.getByTestId("faster-route-dismiss").click();
    });
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(useNavigationStore.getState().route?.summary).toBe("via A46");
  });

  it("accepting immediately switches", () => {
    propose();
    renderBanner();
    const banner = screen.getByTestId("faster-route-banner");
    expect(banner.textContent).toContain("12 min");
    expect(within(banner).getByText("via A61")).toBeInTheDocument();
    act(() => {
      screen.getByTestId("faster-route-accept").click();
    });
    expect(useNavigationStore.getState().route?.summary).toBe("via A61");
    expect(useNavigationStore.getState().routeSelectionIntent).toBe("userSelected");
  });
});
