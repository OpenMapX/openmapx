import { useParkingStore } from "@openmapx/core";
import type { Map as MaplibreMap } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerMapClickMode as registerBuiltInMapClickMode } from "../runtime/mapClickModes";
import {
  configureMapClickOwnership,
  getMapClickOwner,
  pickRegisteredMode,
  registerCustomMapHitTester,
  registerMapClickMode,
} from "./mapClickOwnership";

const map = {} as MaplibreMap;
const point = { x: 10, y: 20 };

function clickEvent() {
  const originalEvent = new MouseEvent("click");
  return { target: map, point, originalEvent };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  useParkingStore.setState({ picking: false });
  configureMapClickOwnership(() => null);
});

describe("custom map hit testers", () => {
  it("custom hit marks the click owned before any handler runs", () => {
    cleanups.push(registerCustomMapHitTester(map, "landmarks", (p) => p.x === 10));
    const event = clickEvent();
    expect(getMapClickOwner(event)).toBe("custom-content");
    // A wrapper sharing the original DOM event sees the same owner.
    expect(getMapClickOwner({ originalEvent: event.originalEvent })).toBe("custom-content");
  });

  it("a picker still wins over custom content", () => {
    useParkingStore.setState({ picking: true });
    cleanups.push(registerCustomMapHitTester(map, "landmarks", () => true));
    expect(getMapClickOwner(clickEvent())).toBe("parking");
  });

  it("unregistering removes the tester", () => {
    const unregister = registerCustomMapHitTester(map, "landmarks", () => true);
    unregister();
    expect(getMapClickOwner(clickEvent())).toBeNull();
  });

  it("a throwing tester is ignored", () => {
    cleanups.push(
      registerCustomMapHitTester(map, "broken", () => {
        throw new Error("boom");
      }),
    );
    expect(getMapClickOwner(clickEvent())).toBeNull();
  });

  it("events without point or map ignore testers", () => {
    cleanups.push(registerCustomMapHitTester(map, "landmarks", () => true));
    expect(getMapClickOwner({ originalEvent: new MouseEvent("click") })).toBeNull();
    expect(getMapClickOwner({ target: map, originalEvent: new MouseEvent("click") })).toBeNull();
  });

  it("a miss leaves the click unowned", () => {
    cleanups.push(registerCustomMapHitTester(map, "landmarks", () => false));
    expect(getMapClickOwner(clickEvent())).toBeNull();
  });
});

describe("map click modes", () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    // Registering an id again replaces its mode, so this clears what a test left.
    for (const id of ["acme", "other"]) {
      registerMapClickMode(id, { isActive: () => false, onPick: () => {} })();
    }
    vi.restoreAllMocks();
  });

  it("an active mode owns the click and receives the point", () => {
    const onPick = vi.fn();
    registerMapClickMode("acme", { isActive: () => true, onPick });
    const event = clickEvent();
    expect(getMapClickOwner(event)).toBe("mode:acme");
    expect(pickRegisteredMode(event, [8, 50])).toBe(true);
    expect(pickRegisteredMode(event, [8, 50])).toBe(false);
    expect(onPick).toHaveBeenCalledExactlyOnceWith([8, 50]);
  });

  it("removal returns clicks to the map", () => {
    const remove = registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    remove();
    expect(getMapClickOwner(clickEvent())).toBeNull();
  });

  it("parking stays ahead", () => {
    registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    useParkingStore.setState({ picking: true });
    expect(getMapClickOwner(clickEvent())).toBe("parking");
  });

  it("a mode whose isActive throws does not own the click", () => {
    registerMapClickMode("acme", {
      isActive: () => {
        throw new Error("x");
      },
      onPick: vi.fn(),
    });
    expect(getMapClickOwner(clickEvent())).toBeNull();
  });

  it("a second registration of an id replaces the first and the first remover is inert", () => {
    const removeFirst = registerMapClickMode("acme", { isActive: () => false, onPick: vi.fn() });
    registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    removeFirst();
    expect(getMapClickOwner(clickEvent())).toBe("mode:acme");
  });

  it("registering an id again keeps its place in the order", () => {
    registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    registerMapClickMode("other", { isActive: () => true, onPick: vi.fn() });
    registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    expect(getMapClickOwner(clickEvent())).toBe("mode:acme");
  });

  it("asks the tool owners before registered modes", () => {
    registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    for (const tool of ["measurement", "travel-time"] as const) {
      configureMapClickOwnership(() => tool);
      expect(getMapClickOwner(clickEvent())).toBe(tool);
    }
    configureMapClickOwnership(() => null);
    expect(getMapClickOwner(clickEvent())).toBe("mode:acme");
  });

  it("gives built-ins the same registry through their runtime module", () => {
    expect(registerBuiltInMapClickMode).toBe(registerMapClickMode);
  });

  it("asks modes in registration order and skips inactive ones", () => {
    registerMapClickMode("acme", { isActive: () => false, onPick: vi.fn() });
    registerMapClickMode("other", { isActive: () => true, onPick: vi.fn() });
    expect(getMapClickOwner(clickEvent())).toBe("mode:other");
  });

  it("a mode yields to custom content only when it is inactive", () => {
    cleanups.push(registerCustomMapHitTester(map, "landmarks", () => true));
    const remove = registerMapClickMode("acme", { isActive: () => true, onPick: vi.fn() });
    expect(getMapClickOwner(clickEvent())).toBe("mode:acme");
    remove();
    expect(getMapClickOwner(clickEvent())).toBe("custom-content");
  });

  it("does not pick for a click that no mode owns or whose mode was removed", () => {
    const onPick = vi.fn();
    expect(pickRegisteredMode(clickEvent(), [8, 50])).toBe(false);
    const remove = registerMapClickMode("acme", { isActive: () => true, onPick });
    const event = clickEvent();
    expect(getMapClickOwner(event)).toBe("mode:acme");
    remove();
    expect(pickRegisteredMode(event, [8, 50])).toBe(false);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("logs a throwing mode once per id and keeps later clicks working", () => {
    const failing = () => {
      throw new Error("x");
    };
    registerMapClickMode("acme", { isActive: failing, onPick: vi.fn() });
    getMapClickOwner(clickEvent());
    getMapClickOwner(clickEvent());
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('"acme"');

    registerMapClickMode("other", { isActive: () => true, onPick: failing });
    const first = clickEvent();
    expect(getMapClickOwner(first)).toBe("mode:other");
    expect(pickRegisteredMode(first, [8, 50])).toBe(true);
    expect(pickRegisteredMode(clickEvent(), [8, 50])).toBe(true);
    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[1]?.[0])).toContain('"other"');
  });
});
