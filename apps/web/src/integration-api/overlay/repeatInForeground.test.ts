import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repeatInForeground } from "./repeatInForeground";

const MINUTE = 60_000;

function show(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("repeatInForeground", () => {
  const refresh = vi.fn();
  let stop = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    refresh.mockClear();
    stop = repeatInForeground(refresh, 2 * MINUTE);
  });
  afterEach(() => {
    stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("repeats at the interval, starting one interval from now", () => {
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(6 * MINUTE);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("does nothing on a hidden page and catches up once when it is shown", () => {
    show("hidden");
    vi.advanceTimersByTime(60 * MINUTE);
    expect(refresh).not.toHaveBeenCalled();

    show("visible");
    vi.advanceTimersByTime(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps the rhythm when the page is hidden for less than the interval", () => {
    vi.advanceTimersByTime(MINUTE);
    show("hidden");
    show("visible");
    vi.advanceTimersByTime(MINUTE - 1);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops for good, also when the page is shown later", () => {
    show("hidden");
    stop();
    show("visible");
    vi.advanceTimersByTime(10 * MINUTE);
    expect(refresh).not.toHaveBeenCalled();
  });
});
