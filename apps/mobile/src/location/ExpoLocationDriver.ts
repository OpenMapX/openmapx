import { THEME_COLORS } from "@openmapx/core/theme";
import * as Location from "expo-location";
import { Platform } from "react-native";
import { ANDROID_FOREGROUND_SERVICE_COPY, type MobileLocale } from "../../config/nativeCopy";
import { NAVIGATION_LOCATION_TASK } from "../background/taskName";
import type {
  CurrentFixOptions,
  LocationDriver,
  LocationFix,
  LocationPermissionState,
  LocationProfile,
  StartOptions,
} from "./LocationDriver";

/**
 * The provisionally selected `LocationDriver`.
 *
 * Chosen from Expo's documented contract, automated lifecycle tests, clean
 * release builds and simulator smoke runs — not from physical-device evidence,
 * which is deferred to the volunteer store beta. If the same driver-specific
 * background failure reproduces twice there, this file is the only one replaced.
 */

function mapAccuracy(profile: LocationProfile): Location.LocationAccuracy {
  return profile.accuracy === "navigation"
    ? Location.LocationAccuracy.BestForNavigation
    : Location.LocationAccuracy.High;
}

function mapActivityType(profile: LocationProfile): Location.LocationActivityType {
  switch (profile.activityType) {
    case "automotive-navigation":
      return Location.LocationActivityType.AutomotiveNavigation;
    case "fitness":
      return Location.LocationActivityType.Fitness;
    case "other-navigation":
      return Location.LocationActivityType.OtherNavigation;
  }
}

/**
 * Collapses Expo's separate foreground/background permission responses into the
 * single state the coordinator reasons about.
 */
export function combinePermissionState(
  foreground: { granted: boolean; canAskAgain: boolean; status: string },
  background: { granted: boolean } | null,
): LocationPermissionState {
  if (!foreground.granted) {
    if (foreground.status === "undetermined") return "not-determined";
    return "denied";
  }
  if (background?.granted) return "background";
  return "foreground";
}

export class ExpoLocationDriver implements LocationDriver {
  /**
   * Serialises every start/stop. `startLocationUpdatesAsync` is not safe to
   * interleave: two concurrent starts can register two streams whose callbacks
   * then double-count every fix.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private activeProfile: LocationProfile | null = null;

  constructor(private locale: MobileLocale = "en") {}

  setLocale(locale: MobileLocale): void {
    this.locale = locale;
  }

  private serialise<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    // Keep the chain alive after a rejection so one failure cannot wedge the
    // driver permanently.
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async getPermissionState(): Promise<LocationPermissionState> {
    const foreground = await Location.getForegroundPermissionsAsync();
    if (!foreground.granted) return combinePermissionState(foreground, null);
    const background = await Location.getBackgroundPermissionsAsync();
    return combinePermissionState(foreground, background);
  }

  async requestForegroundPermission(): Promise<LocationPermissionState> {
    const foreground = await Location.requestForegroundPermissionsAsync();
    return combinePermissionState(foreground, null);
  }

  async requestBackgroundPermission(): Promise<LocationPermissionState> {
    const foreground = await Location.getForegroundPermissionsAsync();
    // Requesting Always before a granted When-In-Use is silently denied on iOS,
    // so the caller is told to complete the foreground step first.
    if (!foreground.granted) return combinePermissionState(foreground, null);
    const background = await Location.requestBackgroundPermissionsAsync();
    return combinePermissionState(foreground, background);
  }

  async isRunning(): Promise<boolean> {
    return Location.hasStartedLocationUpdatesAsync(NAVIGATION_LOCATION_TASK);
  }

  async start(profile: LocationProfile, options: StartOptions = {}): Promise<void> {
    await this.serialise(async () => {
      const running = await Location.hasStartedLocationUpdatesAsync(NAVIGATION_LOCATION_TASK);
      if (running) {
        if (this.sameProfile(profile)) return;
        // Asked here, after every earlier queued step, rather than when the call
        // was made: the screen can lock in between.
        if (options.mayRestart && !options.mayRestart()) return;
        // A profile change replaces the stream rather than adding one. On
        // Android the restart needs the app in the foreground, so the shared
        // driver (`withBackgroundSafeProfiles`) only lets one through then.
        await Location.stopLocationUpdatesAsync(NAVIGATION_LOCATION_TASK);
      }
      await Location.startLocationUpdatesAsync(NAVIGATION_LOCATION_TASK, {
        accuracy: mapAccuracy(profile),
        timeInterval: profile.timeIntervalMs,
        distanceInterval: profile.distanceIntervalMeters,
        activityType: mapActivityType(profile),
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        // Deferred updates are deliberately not requested: they can delay a cue,
        // and no device evidence yet exists that they are safe here.
        ...(Platform.OS === "android"
          ? {
              foregroundService: {
                notificationTitle: ANDROID_FOREGROUND_SERVICE_COPY[this.locale].notificationTitle,
                notificationBody: ANDROID_FOREGROUND_SERVICE_COPY[this.locale].notificationBody,
                notificationColor: THEME_COLORS.light.primary,
                // The Android TaskService patch also honors this at process startup,
                // before restoring a task can request any location updates.
                killServiceOnDestroy: options.foregroundOnly ?? false,
              },
            }
          : {}),
      });
      this.activeProfile = profile;
    });
  }

  /**
   * One position for an ordinary foreground action.
   *
   * When a navigation stream is already running, the last known position is
   * used rather than a second read: registering another source while the
   * session is live is exactly the duplicate producer the driver boundary exists
   * to prevent, and the running stream's fix is fresher anyway.
   *
   * Expo has no deadline of its own: without a signal, indoors for example, its
   * read stays pending. A read that outlives the deadline is left to end alone.
   */
  async getCurrentFix(options: CurrentFixOptions): Promise<LocationFix | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), options.timeoutMs);
    });
    return Promise.race([this.readCurrentFix(options), deadline]).finally(() =>
      clearTimeout(timer),
    );
  }

  private async readCurrentFix(options: CurrentFixOptions): Promise<LocationFix | null> {
    try {
      const known = await Location.getLastKnownPositionAsync({ maxAge: options.maxAgeMs });
      if (known) return toFix(known);
      if (await Location.hasStartedLocationUpdatesAsync(NAVIGATION_LOCATION_TASK)) {
        // A stream is running but has produced nothing recent enough. Waiting is
        // still better than opening a competing one.
        return null;
      }
      const position = await Location.getCurrentPositionAsync({
        accuracy:
          options.accuracy === "precise" ? Location.Accuracy.High : Location.Accuracy.Balanced,
      });
      return toFix(position);
    } catch {
      // A refusal is a null result, not a crash: the caller has a "we could not
      // find you" state and no use for a stack.
      return null;
    }
  }

  async stop(): Promise<void> {
    await this.serialise(async () => {
      const running = await Location.hasStartedLocationUpdatesAsync(NAVIGATION_LOCATION_TASK);
      if (running) await Location.stopLocationUpdatesAsync(NAVIGATION_LOCATION_TASK);
      this.activeProfile = null;
    });
  }

  private sameProfile(profile: LocationProfile): boolean {
    const active = this.activeProfile;
    return (
      active !== null &&
      active.accuracy === profile.accuracy &&
      active.timeIntervalMs === profile.timeIntervalMs &&
      active.distanceIntervalMeters === profile.distanceIntervalMeters &&
      active.activityType === profile.activityType
    );
  }
}

/** Narrows an Expo position to the neutral shape the shared engines use. */
function toFix(position: Location.LocationObject): LocationFix {
  return {
    coords: [position.coords.longitude, position.coords.latitude],
    accuracy: position.coords.accuracy ?? Number.POSITIVE_INFINITY,
    timestampMs: position.timestamp,
    ...(position.coords.speed === null ? {} : { speedMps: position.coords.speed }),
    ...(position.coords.heading === null ? {} : { headingDegrees: position.coords.heading }),
    ...(position.coords.altitude === null ? {} : { altitudeMeters: position.coords.altitude }),
  };
}

/**
 * The grant as the start-permission flow needs it: which level, whether it is
 * precise, and whether the system will still show a prompt.
 */
export async function readLocationPermissionSnapshot(): Promise<{
  permission: LocationPermissionState;
  accuracy?: "precise" | "approximate";
  canAskAgain: boolean;
}> {
  const foreground = await Location.getForegroundPermissionsAsync();
  const background = foreground.granted ? await Location.getBackgroundPermissionsAsync() : null;
  const permission = combinePermissionState(foreground, background);
  const accuracy = foreground.granted ? grantedAccuracy(foreground) : undefined;
  return {
    permission,
    ...(accuracy ? { accuracy } : {}),
    canAskAgain: foreground.canAskAgain,
  };
}

function grantedAccuracy(
  response: Location.LocationPermissionResponse,
): "precise" | "approximate" | undefined {
  if (response.android) return response.android.accuracy === "coarse" ? "approximate" : "precise";
  if (response.ios) return response.ios.accuracy === "reduced" ? "approximate" : "precise";
  return undefined;
}
