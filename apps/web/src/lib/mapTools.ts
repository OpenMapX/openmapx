import { useMeasurementStore } from "@integrations/overlay-tool-measurement/store";
import { useTravelTimeStore } from "@integrations/overlay-tool-travel-time/store";

/** The map tools by overlay id. They keep a state of their own instead of an overlay's. */
const MAP_TOOLS = {
  measurement: useMeasurementStore,
  "travel-time": useTravelTimeStore,
} as const;

type MapToolId = keyof typeof MAP_TOOLS;

export function isMapTool(overlayId: string): overlayId is MapToolId {
  return Object.hasOwn(MAP_TOOLS, overlayId);
}

export function isMapToolActive(tool: MapToolId): boolean {
  return MAP_TOOLS[tool].getState().isActive;
}

export function isAnyMapToolActive(): boolean {
  return Object.values(MAP_TOOLS).some((store) => store.getState().isActive);
}

/** Which tools run, kept up to date. */
export function useActiveMapTools(): Record<MapToolId, boolean> {
  return {
    measurement: useMeasurementStore((s) => s.isActive),
    "travel-time": useTravelTimeStore((s) => s.isActive),
  };
}

/** Starts or stops a map tool and tells whether it runs now. */
export function toggleMapTool(tool: MapToolId): boolean {
  const { isActive, activate, deactivate } = MAP_TOOLS[tool].getState();
  if (isActive) deactivate();
  else activate();
  return !isActive;
}
