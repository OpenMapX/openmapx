import { useNavigationStore } from "@openmapx/core";
import { type GroundSnapshotWire, MOBILE_PROTOCOL_MAX } from "@openmapx/core/navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeMap } from "@/test";
import {
  applyCarCamera,
  attachCarHost,
  carFitMargin,
  carLabelSize,
  carLayout,
  createCarSnapshotReceiver,
  routeLetter,
} from "./carSurface";
import { fixtureSnapshot } from "./harness";

describe("car surface", () => {
  beforeEach(() => useNavigationStore.getState().clearTrip());
  it("stays inert without a host", () => {
    const receive = vi.fn();
    attachCarHost(undefined, receive)();
    expect(receive).not.toHaveBeenCalled();
  });
  it("listens before ready, validates messages, detaches", () => {
    const receive = vi.fn();
    const host = {
      postMessage: vi.fn(),
      onmessage: null as null | ((e: { data: string }) => void),
    };
    const detach = attachCarHost(host, receive);
    expect(host.postMessage).toHaveBeenCalledWith(
      '{"v":1,"type":"car-ready","previewCredits":true}',
    );
    host.onmessage?.({ data: '{"v":1,"type":"car-camera","action":"recenter"}' });
    host.onmessage?.({ data: '{"v":2,"type":"car-camera","action":"recenter"}' });
    expect(receive).toHaveBeenCalledTimes(1);
    detach();
    expect(host.onmessage).toBeNull();
  });
  it.each([
    [1280, 720],
    [800, 480],
    [400, 480],
    [640, 720],
    [800, 240],
    [720, 1280],
  ])("keeps padding within stable area %sx%s", (width, height) => {
    const stable = { top: 24, right: 80, bottom: 24, left: 100 };
    const layout = carLayout({
      v: 1,
      type: "car-viewport",
      width,
      height,
      stable,
      visible: stable,
      dark: false,
    });
    expect(layout.padding.left).toBeGreaterThanOrEqual(100);
    expect(layout.padding.right).toBeGreaterThanOrEqual(80);
    expect(layout.padding.top + layout.padding.bottom).toBeLessThan(height - 40);
    if (width === 400 || height === 240) expect(layout.maxPitch).toBe(25);
  });
  it("applies full/progress through phone store and refuses a delta for another route", () => {
    const error = vi.fn();
    const receive = createCarSnapshotReceiver(error);
    const fixture = fixtureSnapshot();
    if (fixture.type !== "car-snapshot") throw Error();
    receive(fixture.message);
    expect(useNavigationStore.getState().status).toBe("navigating");
    const measuredSpeed = { mps: 13.4, atMs: 5 };
    receive({
      ...fixture.message,
      type: "snapshot.update",
      payload: {
        snapshot: {
          type: "progress",
          kind: "ground",
          sessionId: "car-fixture",
          revision: 2,
          routeId: "fixture-route",
          measuredSpeed,
        },
      },
    });
    expect(useNavigationStore.getState()).toMatchObject({ tripRevision: 2, measuredSpeed });
    receive({
      ...fixture.message,
      type: "snapshot.update",
      payload: {
        snapshot: {
          type: "progress",
          kind: "ground",
          sessionId: "car-fixture",
          revision: 3,
          routeId: "another-route",
        },
      },
    });
    expect(error).toHaveBeenCalledWith("snapshot-gap");
    expect(useNavigationStore.getState().tripRevision).toBe(2);
  });
  it("pan leaves follow and recenter returns to it", () => {
    const { map } = createFakeMap();
    map.panBy = () => map;
    applyCarCamera(map, { v: 1, type: "car-camera", action: "pan", dx: 30, dy: 20 });
    expect(useNavigationStore.getState().cameraMode).toBe("free");
    applyCarCamera(map, { v: 1, type: "car-camera", action: "recenter" });
    expect(useNavigationStore.getState().cameraMode).toBe("follow");
  });
  it("frames the rest of the trip for the route overview", () => {
    const { map } = createFakeMap();
    const fitBounds = vi.fn();
    map.fitBounds = fitBounds as never;
    map.setPadding = (() => map) as never;
    useNavigationStore.setState({
      route: {
        geometry: [
          [6, 50],
          [7, 50.5],
          [13.4, 52.5],
        ],
      } as never,
      progress: { snapped: [6.5, 50.2], segmentIndex: 0 } as never,
    });
    applyCarCamera(map, { v: 1, type: "car-camera", action: "overview" });
    expect(useNavigationStore.getState().cameraMode).toBe("overview");
    // From the car's position on, not the part already driven.
    expect(fitBounds.mock.calls[0]?.[0]).toEqual([
      [6.5, 50.2],
      [13.4, 52.5],
    ]);
  });
  it("frames a date line crossing from the car's snapped position", () => {
    const { map, state } = createFakeMap();
    useNavigationStore.setState({
      route: {
        geometry: [
          [-179, 50],
          [179.75, 50.5],
          [179.5, 51],
        ],
      } as never,
      progress: { snapped: [-179.875, 50.25], segmentIndex: 0 } as never,
    });
    applyCarCamera(map, { v: 1, type: "car-camera", action: "overview" });
    expect(state.cameraTransitions.at(-1)?.options.bounds).toEqual([
      [-180.5, 50.25],
      [-179.875, 51],
    ]);
  });
  it("clears the map after matching terminal state and rejects malformed full routes", () => {
    const error = vi.fn();
    const receive = createCarSnapshotReceiver(error);
    const fixture = fixtureSnapshot();
    if (fixture.type !== "car-snapshot") throw Error();
    receive(fixture.message);
    receive({
      protocolVersion: MOBILE_PROTOCOL_MAX,
      type: "session.stopped",
      messageId: "stop",
      channelNonce: "c",
      sentAtMs: 0,
      payload: { sessionId: "car-fixture", revision: 2, finalStatus: "stopped" },
    });
    expect(useNavigationStore.getState().status).toBe("idle");
    // The ended trip's route and position must not stay drawn on the car map.
    expect(useNavigationStore.getState().route).toBeNull();
    expect(useNavigationStore.getState().progress).toBeNull();
    expect(useNavigationStore.getState().tripSessionId).toBeNull();
    if (fixture.message.type !== "snapshot.update") throw Error();
    receive({
      ...fixture.message,
      payload: {
        snapshot: {
          ...(fixture.message.payload.snapshot as GroundSnapshotWire),
          route: { geometry: "invalid" },
        },
      },
    });
    expect(error).toHaveBeenCalledWith("invalid-snapshot");
  });
});

describe("route preview labels", () => {
  it("letters routes in list order", () => {
    expect([0, 1, 2].map(routeLetter)).toEqual(["A", "B", "C"]);
  });
});

describe("car label sizes", () => {
  it("enlarges plain labels and scales shield text with its shield", () => {
    expect(carLabelSize({ "text-field": "{name}", "text-size": 12 })).toEqual({ textSize: 24 });
    expect(
      carLabelSize({
        "text-field": "{ref}",
        "text-size": 10,
        "icon-image": "road_yellow_{ref_length}",
        "icon-size": 1,
      }),
    ).toEqual({ textSize: 16, iconSize: 1.6 });
  });
});

describe("car framing margin", () => {
  const none = { top: 0, right: 0, bottom: 0, left: 0 };
  it("keeps a generous margin on a full screen and shrinks it in a narrow split", () => {
    expect(carFitMargin({ width: 1190, height: 700 }, none)).toBe(48);
    // Split screen: the list on the left, the media panel and controls on the right.
    expect(
      carFitMargin({ width: 1190, height: 700 }, { top: 92, right: 512, bottom: 12, left: 440 }),
    ).toBe(19);
    expect(
      carFitMargin({ width: 400, height: 300 }, { top: 0, right: 300, bottom: 0, left: 90 }),
    ).toBe(8);
  });
});

it("clears untrusted replacements and rejects events from detached hosts", () => {
  const receive = vi.fn();
  const host = { postMessage: vi.fn(), onmessage: null as null | ((e: { data: string }) => void) };
  const detach = attachCarHost(host, receive);
  const listener = host.onmessage;
  listener?.({
    data: JSON.stringify({
      v: 1,
      type: "car-preview",
      routes: [
        {
          coordinates: [
            [1, 2],
            [3, 4],
          ],
        },
      ],
      selected: 0,
    }),
  });
  expect(receive).toHaveBeenLastCalledWith({ v: 1, type: "car-preview", routes: [] });
  detach();
  listener?.({ data: '{"v":1,"type":"car-camera","action":"recenter"}' });
  expect(receive).toHaveBeenCalledTimes(1);
});

it("rejects a host probe after an impossible replacement viewport", () => {
  const receive = vi.fn();
  const host = { postMessage: vi.fn(), onmessage: null as null | ((e: { data: string }) => void) };
  const detach = attachCarHost(host, receive);
  host.onmessage?.({ data: '{"type":"car-viewport","v":1,"width":0}' });
  host.onmessage?.({
    data: '{"type":"car-credit-probe","v":1,"planId":"p","documentGeneration":2,"probeId":3,"viewportRevision":1,"selected":0}',
  });
  expect(receive.mock.calls).toEqual([[{ v: 1, type: "car-preview", routes: [] }]]);
  const preview = {
    v: 1,
    type: "car-preview",
    planId: "p",
    selected: 0,
    routes: [
      {
        coordinates: [
          [1, 2],
          [3, 4],
        ],
        contributors: [],
      },
    ],
  };
  host.onmessage?.({ data: JSON.stringify(preview) });
  expect(receive).toHaveBeenCalledTimes(1);
  const area = { top: 0, right: 0, bottom: 0, left: 0 };
  const recovered = {
    v: 1,
    type: "car-viewport",
    stable: area,
    visible: area,
    width: 800,
    height: 480,
    dark: false,
  };
  host.onmessage?.({ data: JSON.stringify(recovered) });
  expect(receive.mock.calls.slice(1)).toEqual([[recovered], [preview]]);
  detach();
});
