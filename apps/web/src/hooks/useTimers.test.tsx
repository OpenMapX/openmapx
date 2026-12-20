import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { Suspense, startTransition, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useAnimationFrame,
  useDebouncedValue,
  useInterval,
  useManagedTimeout,
  useTimeout,
  useTransientFlag,
} from "./useTimers";

const neverResolves = new Promise<never>(() => {});

function SuspendWhen({ active }: { active: boolean }) {
  if (active) throw neverResolves;
  return null;
}

describe("useTimers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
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

  it("does not invoke callbacks from an uncommitted suspended transition", () => {
    const observed: string[] = [];
    let startPendingTransition!: () => void;

    function Probe() {
      const [label, setLabel] = useState("committed");
      startPendingTransition = () => {
        startTransition(() => setLabel("pending"));
      };
      useInterval(() => observed.push(`interval:${label}`), 100);
      useTimeout(() => observed.push(`timeout:${label}`), 150);
      return (
        <div>
          <span data-testid="label">{label}</span>
          <Suspense fallback={null}>
            <SuspendWhen active={label === "pending"} />
          </Suspense>
        </div>
      );
    }

    render(<Probe />);
    expect(screen.getByTestId("label")).toHaveTextContent("committed");

    act(() => {
      startPendingTransition();
    });
    expect(screen.getByTestId("label")).toHaveTextContent("committed");

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(observed).toEqual(["interval:committed", "timeout:committed"]);
  });

  it("preserves useTransientFlag reset timer across a suspended close transition", () => {
    let triggerCopy!: () => void;
    let suspendClose!: () => void;

    function DialogProbe({ committedOpen }: { committedOpen: boolean }) {
      const [open, setOpen] = useState(committedOpen);
      const [copied, markCopied] = useTransientFlag(2000, { enabled: open });
      triggerCopy = markCopied;
      suspendClose = () => {
        startTransition(() => setOpen(false));
      };
      return (
        <div>
          <span data-testid="copied">{String(copied)}</span>
          <Suspense fallback={null}>
            <SuspendWhen active={!open} />
          </Suspense>
        </div>
      );
    }

    render(<DialogProbe committedOpen />);
    act(() => triggerCopy());
    expect(screen.getByTestId("copied")).toHaveTextContent("true");

    // Suspended close render must not cancel the active reset timer.
    act(() => suspendClose());
    expect(screen.getByTestId("copied")).toHaveTextContent("true");

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByTestId("copied")).toHaveTextContent("false");
  });
});
