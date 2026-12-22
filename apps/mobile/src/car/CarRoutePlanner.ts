import {
  buildGroundNavigationPackage,
  type CarDestinations,
  carDestinationSchema,
  encodeJourneyIntent,
  type GroundNavigationStartPackage,
  navigationRouteSchema,
} from "@openmapx/core/navigation";
import { fetchDirections } from "@openmapx/core/navigation/api";
import { createNativeApiClient, isUpdateRequired } from "../api/nativeApiClient";
import { createLocationDriver } from "../location/createLocationDriver";
import type { NavigationCoordinator } from "../navigation/NavigationCoordinator";
import type { NavigationStartContext } from "../navigation/startContext";
import { carRowCredit, distinctReceipts, plannedLimitCredits } from "./carRowCredit";

/** Car-facing failure codes; the car shows a distinct message for each. */
export type CarPlanError =
  | "phone-setup"
  | "location-unavailable"
  | "no-route"
  | "network"
  | "update-required"
  | "unavailable";

export function carPlanError(error: unknown): CarPlanError {
  // The app or server needs an update before planning can resume.
  if (isUpdateRequired(error)) return "update-required";
  const message = error instanceof Error ? error.message : "";
  if (message === "phone-setup" || message === "location-unavailable" || message === "no-route")
    return message;
  const name = error instanceof Error ? error.name : "";
  if (name === "ApiRequestAbortedError" || error instanceof TypeError) return "network";
  // The directions API answers an unroutable request with a client error.
  const status = (error as { status?: unknown } | null)?.status;
  if (name === "ApiClientError" && typeof status === "number" && [400, 404, 422].includes(status))
    return "no-route";
  return "unavailable";
}

/** Network work runs outside the coordinator queue and loses authority on stop/supersede. */
export class CarRoutePlanner {
  private generation = 0;
  private controller: AbortController | null = null;
  private candidates: (GroundNavigationStartPackage | null)[] = [];
  constructor(
    private readonly apiOrigin: string,
    private readonly coordinator: () => Promise<NavigationCoordinator>,
    private readonly context: () => NavigationStartContext,
  ) {}
  cancel() {
    this.generation++;
    this.controller?.abort();
    this.candidates = [];
  }
  /** `origin` replaces the phone's position, for Android Auto's simulated test drive. */
  async plan(destination: unknown, preferences: CarDestinations, origin?: [number, number]) {
    this.cancel();
    const generation = this.generation;
    const target = carDestinationSchema.parse(destination);
    const driver = createLocationDriver();
    if ((await driver.getPermissionState()) !== "background") throw new Error("phone-setup");
    let start = origin;
    if (!start) {
      const fix = await driver.getCurrentFix({
        accuracy: "precise",
        maxAgeMs: 10000,
        timeoutMs: 15000,
      });
      if (!fix || Date.now() - fix.timestampMs > 15000 || fix.accuracy > 100)
        throw new Error("location-unavailable");
      start = fix.coords;
    }
    if (generation !== this.generation) return null;
    const controller = new AbortController();
    this.controller = controller;
    const waypoints: [number, number][] = [start, target.coordinates];
    const client = createNativeApiClient(this.apiOrigin);
    const result = await fetchDirections(
      {
        waypoints,
        mode: "driving",
        units: preferences.units,
        lang: preferences.locale,
        avoidHighways: preferences.avoidHighways,
        avoidTolls: preferences.avoidTolls,
        avoidFerries: preferences.avoidFerries,
        avoidClosures: preferences.avoidClosures,
      },
      client,
      { signal: controller.signal, timeoutMs: 15000 },
    );
    if (generation !== this.generation) return null;
    const journey = encodeJourneyIntent({
      mode: "driving",
      waypoints: [
        { coords: start, label: "" },
        { coords: target.coordinates, label: target.label },
      ],
      avoidHighways: preferences.avoidHighways,
      avoidTolls: preferences.avoidTolls,
      avoidFerries: preferences.avoidFerries,
    });
    if (!journey) throw new Error("no-route");
    // Retain the provider's route indices. An unusable candidate must not
    // shift a later route's badge or let a stale click start the next route.
    this.candidates = result.routes.slice(0, 8).map((route) => {
      if (!navigationRouteSchema.safeParse(route).success) return null;
      const built = buildGroundNavigationPackage({
        route,
        journey,
        alternatives: [],
        mode: "driving",
        destinationWaypoints: waypoints,
        routeSelectionIntent: "userSelected",
        routeOptions: {
          avoidHighways: preferences.avoidHighways,
          avoidTolls: preferences.avoidTolls,
          avoidFerries: preferences.avoidFerries,
          avoidClosures: preferences.avoidClosures,
        },
        locale: preferences.locale,
        units: preferences.units,
        settings: {
          voiceEnabled: preferences.voiceEnabled,
          keepScreenOn: preferences.keepScreenOn,
          voiceTiming: preferences.voiceTiming,
        },
      });
      return built.ok ? built.startPackage : null;
    });
    if (!this.candidates.some(Boolean)) throw new Error("no-route");
    return this.previewRoutes().map((preview, index) => {
      const route = this.candidates[index]?.route;
      return {
        ...preview,
        credit: route ? carRowCredit(route, ["duration", "distance"], preferences.locale) : null,
        durationSeconds: Math.max(0, Math.round(route?.duration ?? 0)),
        distanceMeters: Math.max(0, Math.round(route?.distance ?? 0)),
      };
    });
  }
  /** Deliberately omit trip, step, session and engine fields from the renderer wire. */
  previewRoutes() {
    return this.candidates.map((candidate) => {
      if (!candidate) return { coordinates: [] };
      const {
        geometry,
        contributors,
        fieldContributors: fields,
        geometryContributors,
      } = candidate.route;
      const limits = plannedLimitCredits(candidate);
      // Only the rendered fields cross the bridge. A missing or null
      // speed value cannot make an unrelated supplier block the preview.
      const geometrySource = geometryContributors
        ? undefined
        : fields
          ? fields.geometry
          : contributors;
      const useFields = !!fields || limits.length > 0;
      const fieldContributors = {
        ...(useFields && geometrySource && { geometry: distinctReceipts(geometrySource) }),
        ...(fields?.label && { label: distinctReceipts(fields.label) }),
        ...(limits.length && { segmentSpeedLimits: limits }),
      };
      return {
        coordinates: geometry,
        contributors: !useFields && geometrySource ? distinctReceipts(geometrySource) : undefined,
        fieldContributors: Object.keys(fieldContributors).length ? fieldContributors : undefined,
        geometryContributors: geometryContributors?.map((span) => ({
          ...span,
          contributors: distinctReceipts(span.contributors),
        })),
      };
    });
  }
  /** The geometry a start of candidate `index` would drive. */
  candidateGeometry(index: number) {
    return this.candidates[index]?.route.geometry ?? null;
  }
  async start(index: number, replaceSessionId?: string, authorized: () => boolean = () => true) {
    const candidate = this.candidates[index];
    const generation = this.generation;
    if (!candidate) return null;
    const coordinator = await this.coordinator();
    const valid = () =>
      generation === this.generation && candidate === this.candidates[index] && authorized();
    if (!valid()) return null;
    return coordinator.startCarTrip(candidate, this.context, valid, replaceSessionId);
  }
}
