import {
  type BuildGroundPackageInput,
  type BuildGroundPackageResult,
  buildGroundNavigationPackage,
  type GroundNavigationSettings,
  type NavigationRouteOptions,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { isInstalledShell } from "../../mobile/mobileShellEnvironment";

type NavigationPreferences = Pick<
  ReturnType<typeof useNavigationStore.getState>,
  "voiceEnabled" | "keepScreenOn"
>;
type Settings = ReturnType<typeof useSettingsStore.getState>;

const fromNavigation = ({ voiceEnabled, keepScreenOn }: NavigationPreferences) => ({
  voiceEnabled,
  keepScreenOn,
});

const fromSettings = (settings: Settings) => ({
  voiceTiming: settings.voiceGuidanceTiming,
  speedCameraAlerts: settings.speedCameraAlerts,
  incidentAlerts: settings.incidentAlerts,
  avoidIncidents: settings.avoidIncidents,
  fasterRoutes: settings.fasterRoutes,
});

/** What the traveller chose for guidance, as a trip takes it. */
export function groundNavigationSettings(): GroundNavigationSettings {
  return {
    ...fromNavigation(useNavigationStore.getState()),
    ...fromSettings(useSettingsStore.getState()),
  };
}

/** The same for a component, which renders again only when one of them changes. */
export function useGroundNavigationSettings(): GroundNavigationSettings {
  const navigation = useNavigationStore(useShallow(fromNavigation));
  const settings = useSettingsStore(useShallow(fromSettings));
  return useMemo(() => ({ ...navigation, ...settings }), [navigation, settings]);
}

/** The languages a trip can guide in. */
export const tripLocale = (locale: string) => (locale === "de" ? "de" : "en");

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
