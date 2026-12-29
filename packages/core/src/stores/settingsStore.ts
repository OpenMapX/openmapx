import { create } from "zustand";
import { shallow } from "zustand/shallow";
import type { VoiceTiming } from "../navigation/groundSessionPolicy";
import { getStorage } from "../platform/storage";
import { STORAGE_KEYS } from "../platform/storageKeys";
import type { UnitSystem } from "../types/geometry";
import type { DateFormat, TimeFormat } from "../utils/dateTimeFormat";
import { useDirectionsStore } from "./directionsStore";
import {
  LAST_MAP_VIEW_STORAGE_KEY,
  REMEMBER_MAP_VIEW_STORAGE_KEY,
  readRememberMapView,
} from "./lastMapView";

const UNITS_STORAGE_KEY = STORAGE_KEYS.unitSystem.key;
const TIME_FORMAT_STORAGE_KEY = STORAGE_KEYS.timeFormat.key;
const DATE_FORMAT_STORAGE_KEY = STORAGE_KEYS.dateFormat.key;
const VOICE_TIMING_STORAGE_KEY = STORAGE_KEYS.voiceGuidanceTiming.key;
const SPEED_CAMERA_ALERTS_STORAGE_KEY = STORAGE_KEYS.speedCameraAlerts.key;
const AI_SEARCH_STORAGE_KEY = STORAGE_KEYS.aiSearch.key;
const SEARCH_HISTORY_ENABLED_STORAGE_KEY = STORAGE_KEYS.searchHistoryEnabled.key;
const HISTORY_KEYS = [
  STORAGE_KEYS.recentSearches.key,
  STORAGE_KEYS.recentDestinations.key,
  STORAGE_KEYS.recentDestinationsAccount.key,
];
const INCIDENT_ALERTS_STORAGE_KEY = STORAGE_KEYS.incidentAlerts.key;
const AVOID_INCIDENTS_STORAGE_KEY = STORAGE_KEYS.avoidIncidents.key;
const FASTER_ROUTES_STORAGE_KEY = STORAGE_KEYS.fasterRoutes.key;
const AUTO_SWITCH_FASTER_ROUTES_STORAGE_KEY = STORAGE_KEYS.autoSwitchFasterRoutes.key;
const VOICE_NAME_STORAGE_KEY = STORAGE_KEYS.voiceName.key;
const MAP_NORTH_UP_STORAGE_KEY = STORAGE_KEYS.mapNorthUp.key;
const NAVIGATION_3D_STORAGE_KEY = STORAGE_KEYS.navigation3d.key;
const MAP_LOCAL_SCRIPT_STORAGE_KEY = STORAGE_KEYS.mapLocalScript.key;
const TOUCH_ZOOM_BUTTONS_STORAGE_KEY = STORAGE_KEYS.touchZoomButtons.key;
const EV_VEHICLE_ID_STORAGE_KEY = STORAGE_KEYS.evVehicleId.key;
const EV_SOC_TARGET_PCT_STORAGE_KEY = STORAGE_KEYS.evSocTargetPercent.key;
const EV_PREFERRED_NETWORKS_STORAGE_KEY = STORAGE_KEYS.evPreferredNetworks.key;
const EV_AVOIDED_NETWORKS_STORAGE_KEY = STORAGE_KEYS.evAvoidedNetworks.key;
const EV_EXCLUSIVE_NETWORKS_STORAGE_KEY = STORAGE_KEYS.evExclusiveNetworks.key;
const EV_PREFER_CHEAPER_STORAGE_KEY = STORAGE_KEYS.evPreferCheaper.key;
const EV_HOME_PRICE_PER_KWH_STORAGE_KEY = STORAGE_KEYS.evHomePricePerKwh.key;
const EV_HOME_CURRENCY_STORAGE_KEY = STORAGE_KEYS.evHomeCurrency.key;

const TIME_FORMATS: readonly TimeFormat[] = ["auto", "12h", "24h"];
const DATE_FORMATS: readonly DateFormat[] = ["auto", "dmy", "mdy", "ymd"];

/**
 * How early navigation voice prompts fire: `normal` keeps the tuned defaults,
 * `early` announces sooner (more reaction time), `late` closer to the maneuver.
 * The distances each one means are the ground session policy's.
 */
const VOICE_TIMINGS: readonly VoiceTiming[] = ["early", "normal", "late"];

function readUnits(): UnitSystem {
  return getStorage().getString(UNITS_STORAGE_KEY) === "imperial" ? "imperial" : "metric";
}

function readTimeFormat(): TimeFormat {
  const v = getStorage().getString(TIME_FORMAT_STORAGE_KEY);
  return TIME_FORMATS.includes(v as TimeFormat) ? (v as TimeFormat) : "auto";
}

function readDateFormat(): DateFormat {
  const v = getStorage().getString(DATE_FORMAT_STORAGE_KEY);
  return DATE_FORMATS.includes(v as DateFormat) ? (v as DateFormat) : "auto";
}

function readVoiceTiming(): VoiceTiming {
  const v = getStorage().getString(VOICE_TIMING_STORAGE_KEY);
  return VOICE_TIMINGS.includes(v as VoiceTiming) ? (v as VoiceTiming) : "normal";
}

// Speed-camera alerts are opt-in (default off): they're legally restricted in
// some countries and a privacy-sensitive feature, so the user must enable them.
function readSpeedCameraAlerts(): boolean {
  return getStorage().getString(SPEED_CAMERA_ALERTS_STORAGE_KEY) === "true";
}

// Natural-language ("AI") search is on by default; users can opt out for privacy
// or to avoid the inference latency. Stored only when toggled, so an absent value
// means enabled.
function readAiSearch(): boolean {
  return getStorage().getString(AI_SEARCH_STORAGE_KEY) !== "false";
}

function readSearchHistoryEnabled(): boolean {
  return getStorage().getString(SEARCH_HISTORY_ENABLED_STORAGE_KEY) === "true";
}

// Older versions saved data without a preference. Discard it on startup so
// opting in later cannot revive it, even if a linked map skips view restoration.
function removeStoredData(keys: string[]) {
  const storage = getStorage();
  for (const key of keys) {
    try {
      if (storage.getString(key) !== null) storage.remove(key);
    } catch {
      // Restricted storage must not block hydration or keep a feature enabled.
    }
  }
}

// Traffic-incident announcements during navigation are on by default (no legal
// gate, unlike speed cameras); stored only when toggled, so absent means on.
function readIncidentAlerts(): boolean {
  return getStorage().getString(INCIDENT_ALERTS_STORAGE_KEY) !== "false";
}

// Avoid closures/incidents when routing is opt-in (default off); consumed by
// Phase-2 routing exclusion.
function readAvoidIncidents(): boolean {
  // Defaults ON: steering around reported closures is the safer behavior, and
  // the toggle lives in the directions panel's Options for easy opt-out.
  const v = getStorage().getString(AVOID_INCIDENTS_STORAGE_KEY);
  return v === null ? true : v === "true";
}

// Defaults ON: the driver can still decline an offer, but a stopped driver
// should not have to opt in before a quicker way around traffic is found.
function readFasterRoutes(): boolean {
  const v = getStorage().getString(FASTER_ROUTES_STORAGE_KEY);
  return v === null ? true : v === "true";
}

// Defaults OFF: an automatic route switch is more surprising than an offer,
// especially when a driver deliberately picked a slower alternative.
function readAutoSwitchFasterRoutes(): boolean {
  const v = getStorage().getString(AUTO_SWITCH_FASTER_ROUTES_STORAGE_KEY);
  return v === "true";
}

/** Chosen TTS voice by SpeechSynthesisVoice.name; null follows the locale default. */
function readVoiceName(): string | null {
  return getStorage().getString(VOICE_NAME_STORAGE_KEY) || null;
}

/** The driver's 3D navigation choice, remembered for later trips (off until chosen). */
function readNavigation3d(): boolean {
  return getStorage().getString(NAVIGATION_3D_STORAGE_KEY) === "true";
}

function readMapNorthUp(): boolean {
  return getStorage().getString(MAP_NORTH_UP_STORAGE_KEY) === "true";
}

function readShowLocalScript(): boolean {
  return getStorage().getString(MAP_LOCAL_SCRIPT_STORAGE_KEY) !== "false";
}

// Defaults OFF: pinch and double-tap already zoom on a touch screen, so the
// buttons only earn their space for users who can't or don't want to use them.
function readTouchZoomButtons(): boolean {
  return getStorage().getString(TOUCH_ZOOM_BUTTONS_STORAGE_KEY) === "true";
}

/** Last-chosen EV vehicle preset key (`@openmapx/ev-charge-planner`'s `VEHICLE_PRESETS`); null = none picked. */
function readEvVehicleId(): string | null {
  return getStorage().getString(EV_VEHICLE_ID_STORAGE_KEY) || null;
}

function readEvSocTargetPct(): number {
  const v = Number(getStorage().getString(EV_SOC_TARGET_PCT_STORAGE_KEY));
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : 80;
}

function readStringArray(key: string): string[] {
  const raw = getStorage().getString(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function readEvPreferCheaper(): boolean {
  // Default ON: bias stop selection toward cheaper charging unless opted out.
  const v = getStorage().getString(EV_PREFER_CHEAPER_STORAGE_KEY);
  return v === null ? true : v === "true";
}

function readEvHomePricePerKwh(): number | null {
  // Distinguish "never set" from a genuine 0: `Number(null)`/`Number("")`
  // are both 0, which would masquerade as a real tariff and feed a bogus
  // zero cost into the estimate + backend request. Same presence idiom as
  // readEvVehicleId/readVoiceName.
  const raw = getStorage().getString(EV_HOME_PRICE_PER_KWH_STORAGE_KEY);
  if (raw == null || raw === "") return null;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function readEvHomeCurrency(): string {
  return getStorage().getString(EV_HOME_CURRENCY_STORAGE_KEY) || "EUR";
}

interface SettingsState {
  units: UnitSystem;
  setUnits: (u: UnitSystem) => void;
  /** Wall-clock time rendering preference (`auto` follows the locale). */
  timeFormat: TimeFormat;
  setTimeFormat: (f: TimeFormat) => void;
  /** Calendar-date rendering preference (`auto` follows the locale). */
  dateFormat: DateFormat;
  setDateFormat: (f: DateFormat) => void;
  /** How early navigation voice prompts fire. */
  voiceGuidanceTiming: VoiceTiming;
  setVoiceGuidanceTiming: (t: VoiceTiming) => void;
  /** Opt-in speed-camera approach alerts (off by default; region-gated downstream). */
  speedCameraAlerts: boolean;
  setSpeedCameraAlerts: (v: boolean) => void;
  /** Natural-language ("AI") search understanding (on by default; opt-out). */
  aiSearchEnabled: boolean;
  setAiSearchEnabled: (v: boolean) => void;
  /** Opt in to storing recent search queries and destinations on this device. */
  searchHistoryEnabled: boolean;
  setSearchHistoryEnabled: (v: boolean) => void;
  /** Announce traffic incidents ahead during navigation (on by default). */
  incidentAlerts: boolean;
  setIncidentAlerts: (v: boolean) => void;
  /** Avoid closures/incidents when routing (off by default; Phase-2 routing). */
  avoidIncidents: boolean;
  setAvoidIncidents: (v: boolean) => void;
  /** Offer a quicker route when live traffic changes during driving. */
  fasterRoutes: boolean;
  setFasterRoutes: (v: boolean) => void;
  /** Allow unattended faster-route offers to switch the active route. */
  autoSwitchFasterRoutes: boolean;
  setAutoSwitchFasterRoutes: (v: boolean) => void;
  /** Chosen navigation-voice name (SpeechSynthesisVoice.name); null = locale default. */
  voiceName: string | null;
  setVoiceName: (v: string | null) => void;
  /** Keep the map north-up during navigation instead of the default course-up. */
  mapNorthUp: boolean;
  setMapNorthUp: (v: boolean) => void;
  /** Driving trips start in the 3D view; set by the navigation menu's 3D view row. */
  navigation3d: boolean;
  setNavigation3d: (v: boolean) => void;
  /** Show the map's zoom buttons on touch screens too (off by default; always shown with a mouse). */
  touchZoomButtons: boolean;
  setTouchZoomButtons: (v: boolean) => void;
  /** Opt in to reopening the map where it was last left. */
  rememberMapView: boolean;
  setRememberMapView: (v: boolean) => void;
  /** Show non-Latin local place scripts beneath translated map labels (on by default). */
  showLocalScript: boolean;
  setShowLocalScript: (v: boolean) => void;
  /** Last-chosen EV vehicle preset key; null = no vehicle picked yet. */
  evVehicleId: string | null;
  setEvVehicleId: (v: string | null) => void;
  /** User's charge-to preference at each EV stop, 0–100 (default 80). */
  evSocTargetPct: number;
  setEvSocTargetPct: (v: number) => void;
  /** Charging network display names to favour when planning an EV route. */
  evPreferredNetworks: string[];
  setEvPreferredNetworks: (v: string[]) => void;
  /** Charging network display names to de-prioritise when planning an EV route. */
  evAvoidedNetworks: string[];
  setEvAvoidedNetworks: (v: string[]) => void;
  /** Treat `evPreferredNetworks` as a hard whitelist instead of a soft preference. */
  evExclusiveNetworks: boolean;
  setEvExclusiveNetworks: (v: boolean) => void;
  /** Bias EV stop selection toward cheaper session cost (default on). */
  evPreferCheaper: boolean;
  setEvPreferCheaper: (v: boolean) => void;
  /** User's home electricity tariff, for the whole-trip cost estimate. Null = not set. */
  evHomePricePerKwh: number | null;
  setEvHomePricePerKwh: (v: number | null) => void;
  /** Currency of `evHomePricePerKwh`, e.g. "EUR". */
  evHomeCurrency: string;
  setEvHomeCurrency: (v: string) => void;
  /**
   * Re-read the persisted preferences from storage. The store is created at
   * module-eval time, which can run before the platform storage adapter is
   * configured; calling this once on the client (after configuration) ensures
   * the saved choices are applied instead of the defaults.
   */
  hydrate: () => void;
}

// Explicitly choosing the car or the preferred network restriction again
// cancels the one-trip exception, even if the stored preference is unchanged.
function clearEvNetworkRetry() {
  const trip = useDirectionsStore.getState();
  if (trip.evNetworkRetry) trip.setEvNetworkRetry(null);
}

export const useSettingsStore = create<SettingsState>((set) => ({
  units: readUnits(),
  setUnits: (units) => {
    getStorage().setString(UNITS_STORAGE_KEY, units);
    set({ units });
  },
  timeFormat: readTimeFormat(),
  setTimeFormat: (timeFormat) => {
    getStorage().setString(TIME_FORMAT_STORAGE_KEY, timeFormat);
    set({ timeFormat });
  },
  dateFormat: readDateFormat(),
  setDateFormat: (dateFormat) => {
    getStorage().setString(DATE_FORMAT_STORAGE_KEY, dateFormat);
    set({ dateFormat });
  },
  voiceGuidanceTiming: readVoiceTiming(),
  setVoiceGuidanceTiming: (voiceGuidanceTiming) => {
    getStorage().setString(VOICE_TIMING_STORAGE_KEY, voiceGuidanceTiming);
    set({ voiceGuidanceTiming });
  },
  speedCameraAlerts: readSpeedCameraAlerts(),
  setSpeedCameraAlerts: (speedCameraAlerts) => {
    getStorage().setString(SPEED_CAMERA_ALERTS_STORAGE_KEY, String(speedCameraAlerts));
    set({ speedCameraAlerts });
  },
  aiSearchEnabled: readAiSearch(),
  setAiSearchEnabled: (aiSearchEnabled) => {
    getStorage().setString(AI_SEARCH_STORAGE_KEY, String(aiSearchEnabled));
    set({ aiSearchEnabled });
  },
  searchHistoryEnabled: readSearchHistoryEnabled(),
  setSearchHistoryEnabled: (searchHistoryEnabled) => {
    const storage = getStorage();
    storage.setString(SEARCH_HISTORY_ENABLED_STORAGE_KEY, String(searchHistoryEnabled));
    if (!searchHistoryEnabled) removeStoredData(HISTORY_KEYS);
    set({ searchHistoryEnabled });
  },
  incidentAlerts: readIncidentAlerts(),
  setIncidentAlerts: (incidentAlerts) => {
    getStorage().setString(INCIDENT_ALERTS_STORAGE_KEY, String(incidentAlerts));
    set({ incidentAlerts });
  },
  avoidIncidents: readAvoidIncidents(),
  setAvoidIncidents: (avoidIncidents) => {
    getStorage().setString(AVOID_INCIDENTS_STORAGE_KEY, String(avoidIncidents));
    applyRouteSettings({ avoidIncidents });
  },
  fasterRoutes: readFasterRoutes(),
  setFasterRoutes: (fasterRoutes) => {
    getStorage().setString(FASTER_ROUTES_STORAGE_KEY, String(fasterRoutes));
    set({ fasterRoutes });
  },
  autoSwitchFasterRoutes: readAutoSwitchFasterRoutes(),
  setAutoSwitchFasterRoutes: (autoSwitchFasterRoutes) => {
    getStorage().setString(AUTO_SWITCH_FASTER_ROUTES_STORAGE_KEY, String(autoSwitchFasterRoutes));
    set({ autoSwitchFasterRoutes });
  },
  voiceName: readVoiceName(),
  setVoiceName: (voiceName) => {
    getStorage().setString(VOICE_NAME_STORAGE_KEY, voiceName ?? "");
    set({ voiceName });
  },
  navigation3d: readNavigation3d(),
  setNavigation3d: (navigation3d) => {
    getStorage().setString(NAVIGATION_3D_STORAGE_KEY, String(navigation3d));
    set({ navigation3d });
  },
  mapNorthUp: readMapNorthUp(),
  setMapNorthUp: (mapNorthUp) => {
    getStorage().setString(MAP_NORTH_UP_STORAGE_KEY, String(mapNorthUp));
    set({ mapNorthUp });
  },
  touchZoomButtons: readTouchZoomButtons(),
  setTouchZoomButtons: (touchZoomButtons) => {
    getStorage().setString(TOUCH_ZOOM_BUTTONS_STORAGE_KEY, String(touchZoomButtons));
    set({ touchZoomButtons });
  },
  rememberMapView: readRememberMapView(),
  setRememberMapView: (rememberMapView) => {
    const storage = getStorage();
    storage.setString(REMEMBER_MAP_VIEW_STORAGE_KEY, String(rememberMapView));
    if (!rememberMapView) removeStoredData([LAST_MAP_VIEW_STORAGE_KEY]);
    set({ rememberMapView });
  },
  showLocalScript: readShowLocalScript(),
  setShowLocalScript: (showLocalScript) => {
    getStorage().setString(MAP_LOCAL_SCRIPT_STORAGE_KEY, String(showLocalScript));
    set({ showLocalScript });
  },
  evVehicleId: readEvVehicleId(),
  setEvVehicleId: (evVehicleId) => {
    getStorage().setString(EV_VEHICLE_ID_STORAGE_KEY, evVehicleId ?? "");
    set({ evVehicleId });
    clearEvNetworkRetry();
  },
  evSocTargetPct: readEvSocTargetPct(),
  setEvSocTargetPct: (evSocTargetPct) => {
    getStorage().setString(EV_SOC_TARGET_PCT_STORAGE_KEY, String(evSocTargetPct));
    applyRouteSettings({ evSocTargetPct });
  },
  evPreferredNetworks: readStringArray(EV_PREFERRED_NETWORKS_STORAGE_KEY),
  setEvPreferredNetworks: (evPreferredNetworks) => {
    getStorage().setString(EV_PREFERRED_NETWORKS_STORAGE_KEY, JSON.stringify(evPreferredNetworks));
    set({ evPreferredNetworks });
    clearEvNetworkRetry();
  },
  evAvoidedNetworks: readStringArray(EV_AVOIDED_NETWORKS_STORAGE_KEY),
  setEvAvoidedNetworks: (evAvoidedNetworks) => {
    getStorage().setString(EV_AVOIDED_NETWORKS_STORAGE_KEY, JSON.stringify(evAvoidedNetworks));
    applyRouteSettings({ evAvoidedNetworks });
  },
  evExclusiveNetworks: getStorage().getString(EV_EXCLUSIVE_NETWORKS_STORAGE_KEY) === "true",
  setEvExclusiveNetworks: (evExclusiveNetworks) => {
    getStorage().setString(EV_EXCLUSIVE_NETWORKS_STORAGE_KEY, String(evExclusiveNetworks));
    set({ evExclusiveNetworks });
    clearEvNetworkRetry();
  },
  evPreferCheaper: readEvPreferCheaper(),
  setEvPreferCheaper: (evPreferCheaper) => {
    getStorage().setString(EV_PREFER_CHEAPER_STORAGE_KEY, String(evPreferCheaper));
    applyRouteSettings({ evPreferCheaper });
  },
  evHomePricePerKwh: readEvHomePricePerKwh(),
  setEvHomePricePerKwh: (evHomePricePerKwh) => {
    getStorage().setString(EV_HOME_PRICE_PER_KWH_STORAGE_KEY, String(evHomePricePerKwh ?? ""));
    set({ evHomePricePerKwh });
  },
  evHomeCurrency: readEvHomeCurrency(),
  setEvHomeCurrency: (evHomeCurrency) => {
    getStorage().setString(EV_HOME_CURRENCY_STORAGE_KEY, evHomeCurrency);
    set({ evHomeCurrency });
  },
  hydrate: () => {
    const searchHistoryEnabled = readSearchHistoryEnabled();
    const rememberMapView = readRememberMapView();
    if (!searchHistoryEnabled) removeStoredData(HISTORY_KEYS);
    if (!rememberMapView) removeStoredData([LAST_MAP_VIEW_STORAGE_KEY]);
    applyRouteSettings({
      units: readUnits(),
      timeFormat: readTimeFormat(),
      dateFormat: readDateFormat(),
      voiceGuidanceTiming: readVoiceTiming(),
      speedCameraAlerts: readSpeedCameraAlerts(),
      aiSearchEnabled: readAiSearch(),
      searchHistoryEnabled,
      incidentAlerts: readIncidentAlerts(),
      avoidIncidents: readAvoidIncidents(),
      fasterRoutes: readFasterRoutes(),
      autoSwitchFasterRoutes: readAutoSwitchFasterRoutes(),
      voiceName: readVoiceName(),
      mapNorthUp: readMapNorthUp(),
      navigation3d: readNavigation3d(),
      touchZoomButtons: readTouchZoomButtons(),
      rememberMapView,
      showLocalScript: readShowLocalScript(),
      evVehicleId: readEvVehicleId(),
      evSocTargetPct: readEvSocTargetPct(),
      evPreferredNetworks: readStringArray(EV_PREFERRED_NETWORKS_STORAGE_KEY),
      evAvoidedNetworks: readStringArray(EV_AVOIDED_NETWORKS_STORAGE_KEY),
      evExclusiveNetworks: getStorage().getString(EV_EXCLUSIVE_NETWORKS_STORAGE_KEY) === "true",
      evPreferCheaper: readEvPreferCheaper(),
      evHomePricePerKwh: readEvHomePricePerKwh(),
      evHomeCurrency: readEvHomeCurrency(),
    });
  },
}));

// These route inputs live outside the directions store. Account for both
// edits and storage hydration without resetting choices on an unchanged read.
function applyRouteSettings(patch: Partial<SettingsState>) {
  const previous = useSettingsStore.getState();
  useSettingsStore.setState(patch);
  const next = useSettingsStore.getState();
  const closuresChanged = next.avoidIncidents !== previous.avoidIncidents;
  const trip = useDirectionsStore.getState();
  if (closuresChanged && (trip.routingProvider !== null || trip.activeRouteIndex !== 0)) {
    trip.setRoutingProvider(null);
  }

  // An old network exception must not come back if the driver changes a
  // planning option and changes it back. Keep it for price and display edits.
  if (
    trip.evNetworkRetry &&
    (closuresChanged ||
      next.evVehicleId !== previous.evVehicleId ||
      next.evSocTargetPct !== previous.evSocTargetPct ||
      next.evExclusiveNetworks !== previous.evExclusiveNetworks ||
      next.evPreferCheaper !== previous.evPreferCheaper ||
      !shallow(next.evPreferredNetworks, previous.evPreferredNetworks) ||
      !shallow(next.evAvoidedNetworks, previous.evAvoidedNetworks))
  ) {
    trip.setEvNetworkRetry(null);
  }
}
