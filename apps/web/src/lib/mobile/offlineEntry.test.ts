import type { GroundMobileSession } from "@openmapx/core/navigation";
import { nativeSnapshotWireSchema } from "@openmapx/core/navigation";
import { de, en } from "@openmapx/i18n";
import { groundFullSnapshot, groundProgressSnapshot } from "@openmapx/navigation-session";
import { groundSessionFixture } from "@openmapx/navigation-session/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({ deliver: (_message: unknown) => {} }));
vi.mock("maplibre-gl", () => ({}));
vi.mock("./bridgeClient", () => ({
  BridgeClient: class {
    attach() {
      return true;
    }
    subscribe(listener: (message: unknown) => void) {
      shell.deliver = listener;
    }
    async hello() {
      return { selectedProtocolVersion: null };
    }
  },
}));

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("OFFLINE_COPY", { en, de });
  vi.stubGlobal("OFFLINE_LOGOS", {});
  document.body.innerHTML =
    '<header><select></select><button></button></header><strong></strong><div role="status"></div><main></main><footer></footer>';
  await import("./offlineEntry");
  window.dispatchEvent(new Event("load"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("shows a compatibility notice when the bundled map cannot negotiate", async () => {
  await vi.waitFor(() =>
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      en.mobileShell.updateRequired,
    ),
  );
});

it("tells the next turn in the units of the trip, also from an estimated position", () => {
  const session = groundSessionFixture({ status: "active", units: "imperial" });
  /** The trip at a distance from its next turn, as its session has it. */
  const at = (
    revision: number,
    distanceToNextManeuver: number,
    signal?: Partial<GroundMobileSession["payload"]>,
  ): GroundMobileSession => ({
    ...session,
    revision,
    payload: {
      ...session.payload,
      ...signal,
      progress: { snapped: [8.68, 50.11], currentStepIndex: 0, distanceToNextManeuver },
    },
  });
  const show = (snapshot: object) =>
    shell.deliver({
      type: "snapshot.update",
      payload: { snapshot: nativeSnapshotWireSchema.parse(JSON.parse(JSON.stringify(snapshot))) },
    });
  const cue = () => document.querySelector("strong")?.textContent;

  show(groundFullSnapshot(at(2, 3_219)));
  expect(cue()).toBe("2.00 mi: Head north on Beispielstraße");
  show(groundProgressSnapshot(at(3, 1_609.4)));
  expect(cue()).toBe("1.00 mi: Head north on Beispielstraße");
  show(groundProgressSnapshot(at(4, 805, { weakGps: true })));
  expect(cue()).toBe(en.navigation.weakGps);
  show(groundProgressSnapshot(at(5, 1_609.4, { weakGps: true, coasting: true })));
  expect(cue()).toBe("1.00 mi: Head north on Beispielstraße");
});
