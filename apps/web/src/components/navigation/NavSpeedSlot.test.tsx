import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishMapFooterBox } from "@/lib/mapFooterCenter";
import type { SheetFollowTrack } from "@/lib/sheetFollow";
import { NavSpeedSlot } from "./NavSpeedSlot";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const follow = vi.hoisted(() => ({ track: null as SheetFollowTrack | null }));
vi.mock("@/lib/sheetFollow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sheetFollow")>()),
  useSheetFollowTrack: () => follow.track,
}));

beforeEach(() => useNavigationStore.setState({ currentSpeedLimit: 30 }));
afterEach(() => {
  follow.track = null;
  publishMapFooterBox({ docked: false, height: 0 });
  useNavigationStore.setState({ currentSpeedLimit: null, measuredSpeed: null, mode: "driving" });
  useSettingsStore.setState({ units: "metric" });
});

it("lifts the badge above the sheet by the published height without a driving sheet", () => {
  render(<NavSpeedSlot isMobile sheetClearance={240} />);
  const slot = screen.getByTestId("nav-speed");
  expect(getComputedStyle(slot).marginBottom).toBe("240px");
  expect(getComputedStyle(slot).animationName).toBe("none");
});

it("rides a driving sheet's top edge on the compositor instead of a per-frame margin", () => {
  follow.track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };
  render(<NavSpeedSlot isMobile sheetClearance={240} />);
  const slot = screen.getByTestId("nav-speed");
  expect(getComputedStyle(slot).marginBottom).toBe("0px");
  expect(getComputedStyle(slot).animationName).toBe("omx-sheet-follow");
});

it("stands on the map credits, not over them", () => {
  publishMapFooterBox({ docked: false, height: 17 });
  follow.track = { scrollStart: 4, cap: 440, lift: 0, floor: 0 };
  render(<NavSpeedSlot isMobile sheetClearance={240} />);
  expect(getComputedStyle(screen.getByTestId("nav-speed")).marginBottom).toBe("17px");
});

const measure = (mps: number, atMs = Date.now()) =>
  useNavigationStore.setState({ measuredSpeed: { mps, atMs } });

it("shows the speed in the chosen unit, also on a road without a known limit", () => {
  measure(13.4);
  const { rerender } = render(<NavSpeedSlot isMobile sheetClearance={0} />);
  const speed = screen.getByRole("img", { name: "Your speed: 48 km/h" });
  const limit = screen.getByRole("img", { name: "Over the speed limit of 30 km/h" });
  expect([speed, limit].map((badge) => getComputedStyle(badge).width)).toEqual(["56px", "56px"]);

  useSettingsStore.setState({ units: "imperial" });
  useNavigationStore.setState({ currentSpeedLimit: null });
  rerender(<NavSpeedSlot isMobile sheetClearance={0} />);
  expect(screen.getAllByRole("img")).toHaveLength(1);
  expect(screen.getByRole("img", { name: "Your speed: 30 mph" })).toBeVisible();
});

it("neither shows nor judges the last speed once ten seconds brought no other", () => {
  vi.useFakeTimers();
  try {
    measure(13.4);
    render(<NavSpeedSlot isMobile sheetClearance={0} />);
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.getByText("48")).toBeVisible();
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.getByRole("img", { name: "Speed limit: 30 km/h" })).toBeVisible();

    act(() => measure(8));
    expect(screen.getByText("29")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("shows no reading from the future, which would outlast its time", () => {
  measure(13.4, Date.now() + 60_000);
  render(<NavSpeedSlot isMobile sheetClearance={0} />);
  expect(screen.getAllByRole("img")).toHaveLength(1);
});

it("shows no speed on foot", () => {
  measure(1.4);
  useNavigationStore.setState({ mode: "walking" });
  render(<NavSpeedSlot isMobile sheetClearance={0} />);
  expect(screen.getAllByRole("img")).toHaveLength(1);
});
