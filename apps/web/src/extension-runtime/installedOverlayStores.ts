import { createOverlayStore, getRegisteredOverlayStore } from "@openmapx/core";

/**
 * The SDK's `createOverlayStore`. A bundle creates its store at module scope,
 * so an update, which loads the new digest's module, creates it again; the
 * new store takes over whether the overlay was open and its layer visible, so
 * an administrator's update does not switch off an overlay a visitor is
 * looking at. Everything else in the store starts from the new code's values.
 */
export const createInstalledOverlayStore: typeof createOverlayStore = (config) => {
  const previous =
    config.overlayId === undefined ? undefined : getRegisteredOverlayStore(config.overlayId);
  const store = createOverlayStore(config);
  if (previous !== undefined && previous !== (store as unknown)) {
    const { panelOpen, layerVisible, userRevision } = previous.getState();
    store.setState({ panelOpen, layerVisible, userRevision } as Partial<
      ReturnType<typeof store.getState>
    >);
  }
  return store;
};
