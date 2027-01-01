import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useUnexpired } from "./useUnexpired";

interface Item {
  id: string;
  endsAtMs?: number;
}
const START = Date.parse("2026-09-11T12:00:00Z");
const deadlineOf = ({ endsAtMs }: Item) => endsAtMs;
const now = () => Date.now();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

it("drops each item at its own deadline, asking nobody", () => {
  const items: Item[] = [
    { id: "long", endsAtMs: START + 60_000 },
    { id: "short", endsAtMs: START + 5_000 },
    { id: "open" },
    { id: "past", endsAtMs: START },
  ];
  const { result } = renderHook(() => useUnexpired(items, deadlineOf, now));
  const ids = () => result.current.map(({ id }) => id);
  expect(ids()).toEqual(["long", "short", "open"]);
  act(() => vi.advanceTimersByTime(4_999));
  expect(ids()).toContain("short");
  act(() => vi.advanceTimersByTime(1));
  expect(ids()).toEqual(["long", "open"]);
  act(() => vi.advanceTimersByTime(55_000));
  expect(ids()).toEqual(["open"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("gives back the same list while nothing of it has run out, and waits for a far deadline", () => {
  const items: Item[] = [{ id: "far", endsAtMs: START + 90 * 86_400_000 }];
  const { result, rerender, unmount } = renderHook(() => useUnexpired(items, deadlineOf, now));
  rerender();
  expect(result.current).toBe(items);
  // Longer than a timer can wait: it must neither fire at once nor be forgotten.
  act(() => vi.advanceTimersByTime(80 * 86_400_000));
  expect(result.current).toBe(items);
  act(() => vi.advanceTimersByTime(10 * 86_400_000));
  expect(result.current).toEqual([]);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
