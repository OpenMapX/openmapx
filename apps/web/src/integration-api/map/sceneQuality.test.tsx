import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeMap } from "@/test";
import { monitorSceneQuality, useReducedSceneDetail } from "./sceneQuality";

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "timeline");
});

function setup() {
  const fake = createFakeMap({ pitch: 45 });
  let time = 0;
  let frame: FrameRequestCallback | undefined;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frame = callback;
    return 42;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
    frame = undefined;
  });
  Object.defineProperty(document, "timeline", {
    configurable: true,
    value: {
      get currentTime() {
        return time;
      },
    },
  });
  const { result } = renderHook(useReducedSceneDetail);
  const stop = monitorSceneQuality(fake.map);
  function frames(count: number, duration: number) {
    act(() => {
      for (let i = 0; i < count; i++) {
        fake.emit("render");
        time += duration;
        const callback = frame;
        frame = undefined;
        callback?.(time);
      }
    });
  }
  return { fake, frames, result, stop: () => act(stop), pending: () => frame };
}

describe("optional scene detail", () => {
  it("reduces only after two poor windows, then waits for four healthy windows and settled motion", () => {
    const { frames, result, fake, stop, pending } = setup();
    frames(199, 50);
    expect(result.current).toBe(false);
    frames(1, 50);
    expect(result.current).toBe(true);
    frames(999, 20);
    expect(result.current).toBe(true);
    fake.state.moving = true;
    frames(1, 20);
    expect(result.current).toBe(true);
    fake.state.moving = false;
    act(() => fake.emit("moveend"));
    expect(result.current).toBe(false);
    expect(pending()).toBeUndefined();
    stop();
    expect(fake.state.handlers.get("render")?.size ?? 0).toBe(0);
  });

  it("ignores gaps, hidden frames and flat maps, resets on cleanup and leaves no animation loop", () => {
    const { frames, result, fake, stop, pending } = setup();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    frames(300, 60);
    visibility.mockReturnValue("visible");
    fake.state.pitch = 0;
    frames(300, 60);
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    fake.state.pitch = 50;
    frames(10, 2000);
    frames(100, 50);
    expect(result.current).toBe(false);
    frames(100, 50);
    expect(result.current).toBe(true);
    fake.emit("render");
    stop();
    expect(pending()).toBeUndefined();
    expect(result.current).toBe(false);
  });

  it("allows a stable 30 Hz display and does not add separate callbacks for duplicate render events", () => {
    const { frames, result, fake, stop } = setup();
    fake.emit("render");
    fake.emit("render");
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
    frames(400, 1000 / 30);
    expect(result.current).toBe(false);
    stop();
  });
});
