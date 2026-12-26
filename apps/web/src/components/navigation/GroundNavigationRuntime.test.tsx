import { type Route, useNavigationStore } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { CHANNEL_GLOBAL } from "@/lib/mobile/mobileShellEnvironment";
import { showGroundTrip } from "@/test/trips";

const camera = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/useNavCamera", () => ({ useNavCamera: camera }));
vi.mock("@/lib/navigation/useNavLaneGuidance", () => ({ useNavLaneGuidance: () => {} }));

const { GroundNavigationRuntime } = await import("./GroundNavigationRuntime");
const { MobileRuntimeProvider } = await import("@/lib/mobile/MobileRuntimeProvider");

const mount = (scope: unknown) =>
  render(
    <MobileRuntimeProvider webBuildId="web-build-1" scope={scope}>
      <GroundNavigationRuntime />
    </MobileRuntimeProvider>,
  );

const shellScope = () => ({
  [CHANNEL_GLOBAL]: { nonce: "abc123" },
  addEventListener: () => {},
  removeEventListener: () => {},
  ReactNativeWebView: { postMessage: () => {} },
});

const route: Route = {
  distance: 1000,
  duration: 60,
  geometry: [
    [8, 50],
    [8.01, 50],
  ],
  legs: [],
  steps: [],
  mode: "driving",
};

describe("GroundNavigationRuntime", () => {
  beforeEach(() => {
    camera.mockClear();
    useMapAttributionStore.setState({ byLayer: {} });
    showGroundTrip(route);
  });
  afterEach(() => useNavigationStore.getState().clearTrip());

  it.each([
    ["a browser", () => ({})],
    ["the installed app", shellScope],
  ])("keeps the camera following in %s", (_name, scope) => {
    mount(scope());
    expect(camera).toHaveBeenCalled();
  });

  it("credits the source of the landmarks while prompts name them", () => {
    mount({});
    const credits = () => JSON.stringify(useMapAttributionStore.getState().byLayer);
    expect(credits()).not.toContain("OpenStreetMap");
    act(() => showGroundTrip(route, { namesLandmarks: true }));
    expect(credits()).toContain("OpenStreetMap");
    act(() => showGroundTrip(route));
    expect(credits()).not.toContain("OpenStreetMap");
  });
});
