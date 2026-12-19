import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useAnimationFrame,
  useDebouncedValue,
  useInterval,
  useManagedTimeout,
  useTimeout,
  useTransientFlag,
} from "./useTimers";

describe("useTimers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("useTransientFlag activates and resets after durationMs, cleaning up on unmount", () => {
    const { result, unmount } = renderHook(() => useTransientFlag(2000));
    expect(result.current[0]).toBe(false);

    act(() => result.current[1]());
    expect(result.current[0]).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(result.current[0]).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current[0]).toBe(false);

    act(() => result.current[1]());
    unmount();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
  });

  it("useDebouncedValue delays updates and cancels stale timers", () => {
    const { result, rerender } = renderHook(({ value }) => useDebouncedValue(value, 250), {
      initialProps: { value: "a" },
    });
    expect(result.current).toBe("a");

    rerender({ value: "ab" });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(result.current).toBe("a");

    rerender({ value: "abc" });
    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(result.current).toBe("a");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe("abc");
  });

  it("useTimeout and useInterval call latest callbacks and stop when delay is null", () => {
    const onTimeout = vi.fn();
    const onTick = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ delay }: { delay: number | null }) => {
        useTimeout(onTimeout, delay);
        useInterval(onTick, delay);
      },
      { initialProps: { delay: 100 as number | null } },
    );

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTick).toHaveBeenCalledTimes(2);

    rerender({ delay: null });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onTick).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("useManagedTimeout and useAnimationFrame cancel pending work on unmount", () => {
    const fn = vi.fn();
    const rafFn = vi.fn();
    const { result, unmount } = renderHook(() => ({
      timeout: useManagedTimeout(),
      raf: useAnimationFrame(),
    }));

    act(() => {
      result.current.timeout.schedule(fn, 500);
      result.current.raf.schedule(rafFn);
    });
    unmount();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(fn).not.toHaveBeenCalled();
    expect(rafFn).not.toHaveBeenCalled();
  });
});
