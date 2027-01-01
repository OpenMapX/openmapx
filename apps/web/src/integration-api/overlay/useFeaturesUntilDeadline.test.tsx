import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFeaturesUntilDeadline } from "./useFeaturesUntilDeadline";

const NOW = Date.parse("2026-09-11T12:00:00Z");
const inMs = (ms: number) => new Date(NOW + ms).toISOString();
const collection = (...ends: (number | undefined)[]) => ({
  type: "FeatureCollection" as const,
  sources: ["s"],
  features: ends.map((ms, i) => ({
    type: "Feature" as const,
    geometry: { type: "Point" as const, coordinates: [0, 0] },
    properties: { id: i, ...(ms === undefined ? {} : { expiresAt: inMs(ms) }) },
  })),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

it("takes each feature off the map at its deadline without another answer", () => {
  const show = vi.fn();
  const onEnd = vi.fn();
  const { result } = renderHook(() => useFeaturesUntilDeadline(true, show, onEnd));
  const shown = () =>
    show.mock.lastCall?.[0].features.map((f: GeoJSON.Feature) => f.properties?.id);
  const answer = collection(5_000, undefined, 60_000, -1);
  act(() => result.current(answer));
  expect(shown()).toEqual([0, 1, 2]);
  expect(onEnd).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(5_000));
  expect(shown()).toEqual([1, 2]);
  expect(onEnd).toHaveBeenCalledTimes(1);
  expect(show.mock.lastCall?.[0]).toMatchObject({ sources: ["s"] });
  act(() => vi.advanceTimersByTime(55_000));
  expect(shown()).toEqual([1]);
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for the last collection alone, and for none while hidden or gone", () => {
  const show = vi.fn();
  const { result, rerender, unmount } = renderHook(
    ({ visible }) => useFeaturesUntilDeadline(visible, show),
    { initialProps: { visible: true } },
  );
  const open = collection(undefined);
  act(() => result.current(collection(5_000)));
  act(() => result.current(open));
  expect(show).toHaveBeenLastCalledWith(open);
  expect(vi.getTimerCount()).toBe(0);
  act(() => result.current(collection(5_000)));
  rerender({ visible: false });
  expect(vi.getTimerCount()).toBe(0);
  act(() => result.current(collection(5_000)));
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
