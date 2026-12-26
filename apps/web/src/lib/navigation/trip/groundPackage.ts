import {
  type BuildGroundPackageInput,
  type BuildGroundPackageResult,
  buildGroundNavigationPackage,
  type GroundNavigationSettings,
  type NavigationRouteOptions,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { isInstalledShell } from "../../mobile/mobileShellEnvironment";
import type { TripSettingsPatch } from "./tripCommands";

/** What the traveller chose for guidance, as a trip takes it. */
export function groundNavigationSettings(): GroundNavigationSettings {
  const { voiceEnabled, keepScreenOn } = useNavigationStore.getState();
  const settings = useSettingsStore.getState();
  return {
    voiceEnabled,
    keepScreenOn,
    voiceTiming: settings.voiceGuidanceTiming,
    speedCameraAlerts: settings.speedCameraAlerts,
    incidentAlerts: settings.incidentAlerts,
    avoidIncidents: settings.avoidIncidents,
    fasterRoutes: settings.fasterRoutes,
    autoSwitchFasterRoutes: settings.autoSwitchFasterRoutes,
  };
}

/** All that a trip under way can be told of the traveller's preferences. */
export function tripSettings(locale: string): TripSettingsPatch {
  return {
    ...groundNavigationSettings(),
    units: useSettingsStore.getState().units,
    locale: locale === "de" ? "de" : "en",
  };
}

/** A route to follow, with the trip it belongs to. */
export interface GroundTripInput
  extends Omit<BuildGroundPackageInput, "routeOptions" | "settings" | "inPage"> {
  routeOptions: NavigationRouteOptions;
}

/** The ground trip as a trip session takes it, to start or to follow from now on. */
export function groundPackage(input: GroundTripInput): BuildGroundPackageResult {
  return buildGroundNavigationPackage({
    ...input,
    routeOptions: { ...input.routeOptions },
    settings: groundNavigationSettings(),
    inPage: !isInstalledShell(),
  });
}
