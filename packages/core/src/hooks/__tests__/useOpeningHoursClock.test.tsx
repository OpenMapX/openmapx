import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeServerClock, resetServerClockForTests } from "../../api/serverClock";
import { presentOpeningHoursInfo } from "../../opening-hours/openingHoursClient";
import { useOpeningHoursClock } from "../useOpeningHoursClock";

describe("mounted opening-hours freshness", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetServerClockForTests();
  });

  it("neutralizes an unchanged cached object after its calculation expires", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T10:00:00Z"));
    const info = {
      status: { isOpen: true },
      isAlwaysOpen: false,
      weekBitmap: "",
      validUntil: new Date(Date.now() + 60_000).toISOString(),
    };
    const { result } = renderHook(() => {
      const now = useOpeningHoursClock();
      return presentOpeningHoursInfo(info, "Mo-Su 10:00-18:00", now)?.status;
    });
    expect(result.current?.isOpen).toBe(true);
    act(() => vi.advanceTimersByTime(75_000));
    expect(result.current).toMatchObject({ isOpen: false, isUnknown: true });
  });

  it("judges a fresh verdict by the server's clock when the device runs ahead", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T10:05:00Z"));
    // The server answered at 10:00:00, five minutes behind this device.
    observeServerClock(
      new Headers({ "cache-control": "no-store", date: "Sat, 26 Sep 2026 10:00:00 GMT" }),
      Date.now(),
      Date.now(),
    );
    const info = {
      status: { isOpen: true },
      isAlwaysOpen: false,
      weekBitmap: "",
      validUntil: "2026-09-26T10:01:00.000Z",
    };
    const { result } = renderHook(() => {
      const now = useOpeningHoursClock();
      return presentOpeningHoursInfo(info, "Mo-Su 10:00-18:00", now)?.status;
    });
    expect(result.current?.isOpen).toBe(true);
    act(() => vi.advanceTimersByTime(75_000));
    expect(result.current).toMatchObject({ isOpen: false, isUnknown: true });
  });

  it("re-judges a mounted verdict as soon as the server clock is measured", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T10:05:00Z"));
    const info = {
      status: { isOpen: true },
      isAlwaysOpen: false,
      weekBitmap: "",
      validUntil: "2026-09-26T10:01:00.000Z",
    };
    const { result } = renderHook(() => {
      const now = useOpeningHoursClock();
      return presentOpeningHoursInfo(info, "Mo-Su 10:00-18:00", now)?.status;
    });
    // By the device clock, five minutes ahead, the verdict looks expired.
    expect(result.current).toMatchObject({ isUnknown: true });
    act(() =>
      observeServerClock(
        new Headers({ "cache-control": "no-store", date: "Sat, 26 Sep 2026 10:00:00 GMT" }),
        Date.now(),
        Date.now(),
      ),
    );
    expect(result.current?.isOpen).toBe(true);
  });
});
