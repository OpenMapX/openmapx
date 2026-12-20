import type * as maplibregl from "maplibre-gl";
import { type DependencyList, StrictMode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { createFakeMap, render } from "@/test";
import {
  type MapStyleEffectCallback,
  type MapStyleTarget,
  useMapStyleEffect,
} from "./useMapStyleEffect";

interface HarnessProps {
  target: MapStyleTarget;
  effect: MapStyleEffectCallback;
  deps?: DependencyList;
  enabled?: boolean;
  requireMapReady?: boolean;
  onInactive?: () => void;
}

function Harness({ target, effect, deps, enabled, requireMapReady, onInactive }: HarnessProps) {
  useMapStyleEffect(target, effect, { deps, enabled, requireMapReady, onInactive });
  return null;
}

describe("useMapStyleEffect", () => {
  it("waits until mapReady is true and mapRef.current is populated, then cleans up on unmount", () => {
    const fake = createFakeMap();
    const mapRef: { current: maplibregl.Map | null } = { current: null };
    const cleanup = vi.fn();
    const effect = vi.fn(() => cleanup);

    const view = render(
      <Harness target={{ mapRef, mapReady: false, styleVersion: 0 }} effect={effect} />,
    );
    expect(effect).not.toHaveBeenCalled();

    // Still null mapRef.current even with mapReady true
    view.rerender(<Harness target={{ mapRef, mapReady: true, styleVersion: 0 }} effect={effect} />);
    expect(effect).not.toHaveBeenCalled();

    // Populate mapRef and announce via styleVersion
    mapRef.current = fake.map;
    view.rerender(<Harness target={{ mapRef, mapReady: true, styleVersion: 1 }} effect={effect} />);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(effect).toHaveBeenCalledWith(fake.map, 1);
    expect(cleanup).not.toHaveBeenCalled();

    view.unmount();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("tears down and re-binds when styleVersion announces a replacement map instance", () => {
    const first = createFakeMap();
    const second = createFakeMap();
    const mapRef: { current: maplibregl.Map | null } = { current: first.map };
    const events: string[] = [];

    const effect = (map: maplibregl.Map, version: number) => {
      const label = map === first.map ? "first" : "second";
      events.push(`mount:${label}:${version}`);
      return () => {
        events.push(`cleanup:${label}:${version}`);
      };
    };

    const view = render(
      <Harness target={{ mapRef, mapReady: true, styleVersion: 0 }} effect={effect} />,
    );
    expect(events).toEqual(["mount:first:0"]);

    mapRef.current = second.map;
    view.rerender(<Harness target={{ mapRef, mapReady: true, styleVersion: 1 }} effect={effect} />);
    expect(events).toEqual(["mount:first:0", "cleanup:first:0", "mount:second:1"]);

    view.unmount();
    expect(events).toEqual([
      "mount:first:0",
      "cleanup:first:0",
      "mount:second:1",
      "cleanup:second:1",
    ]);
  });

  it("does not re-run when only the inline effect closure identity changes", () => {
    const fake = createFakeMap();
    const target: MapStyleTarget = {
      mapRef: { current: fake.map },
      mapReady: true,
      styleVersion: 0,
    };
    const runs = vi.fn();
    const cleanups = vi.fn();

    const view = render(
      <Harness
        target={target}
        effect={() => {
          runs("v1");
          return () => cleanups("v1");
        }}
      />,
    );
    view.rerender(
      <Harness
        target={target}
        effect={() => {
          runs("v2");
          return () => cleanups("v2");
        }}
      />,
    );

    expect(runs).toHaveBeenCalledTimes(1);
    expect(runs).toHaveBeenCalledWith("v1");
    expect(cleanups).not.toHaveBeenCalled();

    view.unmount();
    expect(cleanups).toHaveBeenCalledTimes(1);
    expect(cleanups).toHaveBeenCalledWith("v1");
  });

  it("re-runs with the latest closure when options.deps change using Object.is semantics", () => {
    const fake = createFakeMap();
    const target: MapStyleTarget = {
      mapRef: { current: fake.map },
      mapReady: true,
      styleVersion: 0,
    };
    const seen: unknown[] = [];
    const cleanups = vi.fn();

    const view = render(
      <Harness
        target={target}
        deps={[Number.NaN, "a"]}
        effect={() => {
          seen.push("first");
          return cleanups;
        }}
      />,
    );
    expect(seen).toEqual(["first"]);

    // NaN equals NaN under Object.is — should not re-run
    view.rerender(
      <Harness
        target={target}
        deps={[Number.NaN, "a"]}
        effect={() => {
          seen.push("should-not-run");
          return cleanups;
        }}
      />,
    );
    expect(seen).toEqual(["first"]);
    expect(cleanups).not.toHaveBeenCalled();

    // Value change triggers cleanup + re-run with latest closure
    view.rerender(
      <Harness
        target={target}
        deps={[Number.NaN, "b"]}
        effect={() => {
          seen.push("second");
          return cleanups;
        }}
      />,
    );
    expect(seen).toEqual(["first", "second"]);
    expect(cleanups).toHaveBeenCalledTimes(1);

    // Length change triggers cleanup + re-run
    view.rerender(
      <Harness
        target={target}
        deps={[Number.NaN, "b", 3]}
        effect={() => {
          seen.push("third");
          return cleanups;
        }}
      />,
    );
    expect(seen).toEqual(["first", "second", "third"]);
    expect(cleanups).toHaveBeenCalledTimes(2);
  });

  it("gates execution and runs cleanup when options.enabled toggles", () => {
    const fake = createFakeMap();
    const target: MapStyleTarget = {
      mapRef: { current: fake.map },
      mapReady: true,
      styleVersion: 0,
    };
    const cleanup = vi.fn();
    const effect = vi.fn(() => cleanup);

    const view = render(<Harness target={target} enabled={false} effect={effect} />);
    expect(effect).not.toHaveBeenCalled();

    view.rerender(<Harness target={target} enabled effect={effect} />);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();

    view.rerender(<Harness target={target} enabled={false} effect={effect} />);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(effect).toHaveBeenCalledTimes(1);

    view.rerender(<Harness target={target} enabled effect={effect} />);
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it("does not re-run when the effect synchronously triggers a state update", () => {
    const fake = createFakeMap();
    const target: MapStyleTarget = {
      mapRef: { current: fake.map },
      mapReady: true,
      styleVersion: 0,
    };
    const effectCalls = vi.fn();

    function StatefulHarness() {
      const [zoom, setZoom] = useState(0);
      useMapStyleEffect(
        target,
        (map) => {
          effectCalls(map);
          setZoom(map.getZoom());
        },
        { deps: ["stable"] },
      );
      return <span>{zoom}</span>;
    }

    render(<StatefulHarness />);
    expect(effectCalls).toHaveBeenCalledTimes(1);
  });

  it("handles React StrictMode mount-cleanup-remount cleanly", () => {
    const fake = createFakeMap();
    const target: MapStyleTarget = {
      mapRef: { current: fake.map },
      mapReady: true,
      styleVersion: 0,
    };
    const cleanup = vi.fn();
    const effect = vi.fn(() => cleanup);

    const view = render(
      <StrictMode>
        <Harness target={target} deps={["strict"]} effect={effect} />
      </StrictMode>,
    );
    // StrictMode runs mount -> cleanup -> remount once
    expect(effect).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // Re-rendering with the same deps must not re-run
    view.rerender(
      <StrictMode>
        <Harness target={target} deps={["strict"]} effect={effect} />
      </StrictMode>,
    );
    expect(effect).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("attaches before mapReady when requireMapReady is false", () => {
    const fake = createFakeMap();
    const mapRef: { current: maplibregl.Map | null } = { current: fake.map };
    const cleanup = vi.fn();
    const effect = vi.fn(() => cleanup);

    const view = render(
      <Harness
        target={{ mapRef, mapReady: false, styleVersion: 0 }}
        requireMapReady={false}
        effect={effect}
      />,
    );
    expect(effect).toHaveBeenCalledTimes(1);
    expect(effect).toHaveBeenLastCalledWith(fake.map, 0);

    // Style reload still re-runs cleanly
    view.rerender(
      <Harness
        target={{ mapRef, mapReady: false, styleVersion: 1 }}
        requireMapReady={false}
        effect={effect}
      />,
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(effect).toHaveBeenCalledTimes(2);
    expect(effect).toHaveBeenLastCalledWith(fake.map, 1);

    // Clearing the map tears down without requiring mapReady to change
    mapRef.current = null;
    view.rerender(
      <Harness
        target={{ mapRef, mapReady: false, styleVersion: 2 }}
        requireMapReady={false}
        effect={effect}
      />,
    );
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it("calls onInactive on mount when inactive and when the map disappears with mapReady still true", () => {
    const fake = createFakeMap();
    const mapRef: { current: maplibregl.Map | null } = { current: null };
    const cleanup = vi.fn();
    const effect = vi.fn(() => cleanup);
    const onInactive = vi.fn();

    const view = render(
      <Harness
        target={{ mapRef, mapReady: true, styleVersion: 0 }}
        effect={effect}
        onInactive={onInactive}
      />,
    );
    expect(effect).not.toHaveBeenCalled();
    expect(onInactive).toHaveBeenCalledTimes(1);

    // Map mounts -> runs effect, does not re-run onInactive
    mapRef.current = fake.map;
    view.rerender(
      <Harness
        target={{ mapRef, mapReady: true, styleVersion: 1 }}
        effect={effect}
        onInactive={onInactive}
      />,
    );
    expect(effect).toHaveBeenCalledTimes(1);
    expect(onInactive).toHaveBeenCalledTimes(1);

    // Normal style swap on the same map does NOT call onInactive
    view.rerender(
      <Harness
        target={{ mapRef, mapReady: true, styleVersion: 2 }}
        effect={effect}
        onInactive={onInactive}
      />,
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(effect).toHaveBeenCalledTimes(2);
    expect(onInactive).toHaveBeenCalledTimes(1);

    // Map disappears during a replacement gap while mapReady stays true -> cleanup + onInactive
    mapRef.current = null;
    view.rerender(
      <Harness
        target={{ mapRef, mapReady: true, styleVersion: 3 }}
        effect={effect}
        onInactive={onInactive}
      />,
    );
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(onInactive).toHaveBeenCalledTimes(2);
  });
});
