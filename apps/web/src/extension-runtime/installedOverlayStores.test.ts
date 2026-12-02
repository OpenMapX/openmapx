import { createOverlayStore, getRegisteredOverlayStore } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { createInstalledOverlayStore } from "./installedOverlayStores";

describe("overlay stores created through the SDK", () => {
  it("keep the overlay the visitor had open when an update creates the store again", () => {
    const first = createInstalledOverlayStore({ overlayId: "ext-updated", extra: { level: 1 } });
    first.getState().openPanel();
    const revision = first.getState().userRevision;

    const second = createInstalledOverlayStore({ overlayId: "ext-updated", extra: { level: 2 } });
    expect(getRegisteredOverlayStore("ext-updated")).toBe(second);
    expect(second.getState()).toMatchObject({
      panelOpen: true,
      layerVisible: true,
      userRevision: revision,
      level: 2,
    });
  });

  it("start closed when nothing was registered under the id", () => {
    const store = createInstalledOverlayStore({ overlayId: "ext-fresh", extra: {} });
    expect(store.getState()).toMatchObject({ panelOpen: false, layerVisible: false });
  });

  it("leave the host's own re-creation resetting the store", () => {
    createOverlayStore({ overlayId: "ext-host", extra: {} }).getState().openPanel();
    const again = createOverlayStore({ overlayId: "ext-host", extra: {} });
    expect(again.getState().panelOpen).toBe(false);
  });
});
