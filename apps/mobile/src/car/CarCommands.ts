import { supportsStaticCarCredit } from "@openmapx/core/attribution";
import {
  type CarDestinations,
  carDestinationSchema,
  carPreviewSchema,
  MAX_MESSAGE_BYTES,
  measurementDistanceParts,
} from "@openmapx/core/navigation";
import { fetchGeocode, nativeGeocodeResponseSchema } from "@openmapx/core/navigation/api";
import type { NavigationCoordinator } from "@openmapx/navigation-session";
import { isUpdateRequired } from "@openmapx/navigation-session";
import { createNativeApiClient } from "../api/nativeApiClient";
import { readCarDestinations } from "../bridge/receiveCarDestinations";
import { createLocationDriver } from "../location/createLocationDriver";
import { CarRoutePlanner, carPlanError } from "./CarRoutePlanner";
import { carRowCredit } from "./carRowCredit";
import type { NativeCar } from "./nativeCar";

/**
 * Where Android Auto's simulated test drive starts (NF-7). The instance's routing and
 * search cover Germany only, so the drive happens in Berlin wherever the reviewer is.
 */
// South of Alexanderplatz: the route to the Brandenburg Gate starts without a U-turn.
export const AUTO_DRIVE_ORIGIN: [number, number] = [13.4124, 52.5194];

const EMPTY_PREVIEW = JSON.stringify({ v: 1, type: "car-preview", routes: [] });
/** Start refusals the driver can only resolve on the phone. */
const PHONE_SETUP_CODES = new Set(["app-not-visible", "permission-denied"]);

/** Owns cancellable public requests; raw URLs and coordinates never reach logs. */
export class CarCommands {
  private planner: CarRoutePlanner;
  private connected = true;
  private eligible = false;
  private plan: {
    id: string;
    selected: number;
    routes: NonNullable<Awaited<ReturnType<CarRoutePlanner["plan"]>>>;
  } | null = null;
  private previewing = false;
  private starting = false;
  /** Set only by the host's `onAutoDriveEnabled`; lasts for this car session. */
  private autoDrive = false;
  private search: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private searchGeneration = 0;
  private commandGeneration = 0;
  constructor(
    private readonly native: NativeCar,
    private readonly webOrigin: string,
    private readonly apiOrigin: string,
    coordinator: () => Promise<NavigationCoordinator>,
    private readonly prepareAutoDrive: (
      geometry: readonly (readonly [number, number])[],
    ) => Promise<void> = async () => {},
    private readonly stopAutoDrive: () => Promise<void> = async () => {},
  ) {
    this.planner = new CarRoutePlanner(apiOrigin, coordinator, () => ({
      kind: "car",
      hostAuthorized: this.connected,
      locationServiceStartAllowed: this.eligible,
    }));
  }
  cancel() {
    this.commandGeneration++;
    this.plan = null;
    if (this.previewing) {
      this.previewing = false;
      void this.native.preview(EMPTY_PREVIEW).catch(() => {});
    }
    this.planner.cancel();
    this.searchGeneration++;
    this.search?.abort();
    if (this.timer) clearTimeout(this.timer);
  }
  disconnect() {
    this.connected = false;
    this.cancel();
  }
  async handle(raw: string): Promise<boolean> {
    if (raw === "destinations-changed") {
      this.cancel();
      return true;
    }
    if (raw === "auto-drive") {
      this.autoDrive = true;
      return true;
    }
    if (!raw.startsWith("car:")) return false;
    const command = JSON.parse(raw.slice(4)) as {
      action?: string;
      planId?: string;
      destination?: unknown;
      query?: string;
      index?: number;
      replaceSessionId?: string;
    };
    if (command.action === "cancel") {
      this.cancel();
      return true;
    }
    if (command.action === "plan") this.cancel();
    const generation = this.commandGeneration;
    const preferences = readCarDestinations(this.webOrigin);
    if (!this.connected || generation !== this.commandGeneration) return true;
    if (!preferences) {
      await this.native.result(JSON.stringify({ error: "phone-setup" }));
      return true;
    }
    if (command.action === "search") {
      this.searchGeneration++;
      const generation = this.searchGeneration;
      this.search?.abort();
      if (this.timer) clearTimeout(this.timer);
      const query = command.query?.trim().slice(0, 160) ?? "";
      if (!query) {
        await this.native.result(JSON.stringify({ results: [] }));
        return true;
      }
      this.timer = setTimeout(() => {
        void this.runSearch(query, preferences, generation);
      }, 350);
    }
    if (command.action === "plan") {
      // A simulated drive needs no location service, so the phone's state does not gate it.
      this.eligible =
        this.autoDrive ||
        (await this.native.startEligible()) ||
        (await createLocationDriver().isRunning());
      if (!this.connected || generation !== this.commandGeneration) return true;
      if (!this.eligible) {
        await this.native.result(JSON.stringify({ error: "phone-setup" }));
        return true;
      }
      if (typeof command.planId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(command.planId)) {
        await this.native.result(JSON.stringify({ error: "unavailable" }));
        return true;
      }
      let routes: Awaited<ReturnType<CarRoutePlanner["plan"]>>;
      try {
        routes = await this.planner.plan(
          carDestinationSchema.parse(command.destination),
          preferences,
          this.autoDrive ? AUTO_DRIVE_ORIGIN : undefined,
        );
      } catch (error) {
        if (this.connected && generation === this.commandGeneration)
          await this.native.result(JSON.stringify({ error: carPlanError(error) }));
        return true;
      }
      if (routes && this.connected && generation === this.commandGeneration) {
        const plan = { id: command.planId, selected: 0, routes };
        this.plan = plan;
        await this.sendPreview(plan, generation);
        if (this.commandGeneration !== generation || this.plan !== plan) return true;
        await this.native.result(
          JSON.stringify({
            planId: plan.id,
            routes: routes.map(({ durationSeconds, distanceMeters, credit }, index) =>
              credit === null
                ? { index, credit }
                : {
                    index,
                    credit,
                    durationSeconds,
                    distanceMeters,
                    distance: measurementDistanceParts(distanceMeters, preferences.units),
                  },
            ),
          }),
        );
      }
    }
    const plan = this.plan;
    const index = command.index;
    if (
      !plan ||
      command.planId !== plan.id ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      plan.routes[index]?.credit == null
    )
      return true;
    if (command.action === "select") {
      plan.selected = index;
      await this.sendPreview(plan, ++this.commandGeneration);
    }
    if (command.action === "start" && plan.selected === index && !this.starting) {
      this.starting = true;
      try {
        await this.start(plan.id, index, generation, command.replaceSessionId);
      } finally {
        this.starting = false;
      }
    }
    return true;
  }
  private async sendPreview(plan: NonNullable<CarCommands["plan"]>, generation: number) {
    this.previewing = false;
    const parsed = carPreviewSchema.safeParse({
      v: 1,
      type: "car-preview",
      planId: plan.id,
      selected: plan.selected,
      routes: plan.routes.map(
        ({ coordinates, contributors, fieldContributors, geometryContributors }) => ({
          coordinates,
          contributors,
          fieldContributors,
          geometryContributors,
        }),
      ),
    });
    if (
      parsed.success &&
      parsed.data.routes.every((route) => {
        const geometry =
          route.geometryContributors?.flatMap((span) => span.contributors) ??
          route.fieldContributors?.geometry ??
          route.contributors ??
          [];
        return [
          ...geometry,
          ...(route.fieldContributors?.label ?? []),
          ...(route.fieldContributors?.segmentSpeedLimits ?? []),
        ].every(supportsStaticCarCredit);
      })
    ) {
      const json = JSON.stringify(parsed.data);
      if (new TextEncoder().encode(json).byteLength <= MAX_MESSAGE_BYTES) {
        try {
          // Set before the await so cancel also clears an in-flight replay.
          this.previewing = true;
          await this.native.preview(json);
          return;
        } catch {
          if (generation !== this.commandGeneration) return;
          this.previewing = false;
        }
      }
    }
    await this.native.preview(EMPTY_PREVIEW).catch(() => {});
  }

  private async probe(planId: string, index: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.native.requestCredits(planId, index),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 2000);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async start(
    planId: string,
    index: number,
    generation: number,
    replaceSessionId?: string,
  ) {
    const current = () =>
      this.connected &&
      this.commandGeneration === generation &&
      this.plan?.id === planId &&
      this.plan.selected === index;
    const refuse = async (error: string) => {
      if (current()) await this.native.result(JSON.stringify({ started: false, error }));
    };
    this.eligible =
      this.autoDrive ||
      (await this.native.startEligible()) ||
      (await createLocationDriver().isRunning());
    if (!current()) return;
    if (!this.eligible) return refuse("phone-setup");
    const geometry = this.planner.candidateGeometry(index);
    if (!this.previewing || !geometry) return refuse("credit-unavailable");
    const token = await this.probe(planId, index);
    // The coordinator calls this synchronously again after waiting for its
    // serial queue, and between permission, replacement and preparation work.
    const authorized = () => current() && !!token && this.native.creditsCurrent(token);
    if (!authorized()) return refuse("credit-unavailable");
    let started = false;
    let prepared = false;
    try {
      if (this.autoDrive) {
        prepared = true;
        await this.prepareAutoDrive(geometry);
      }
      if (!authorized()) return refuse("credit-unavailable");
      const response = await this.planner.start(index, replaceSessionId, authorized);
      started = response?.type === "session.started";
      if (!current()) return;
      if (started) {
        this.plan = null;
        this.previewing = false;
        await this.native.preview(EMPTY_PREVIEW).catch(() => {});
        if (generation === this.commandGeneration)
          await this.native.result(JSON.stringify({ started: true }));
        return;
      }
      const code =
        response?.type === "native.error"
          ? (response.payload as { code?: string }).code
          : undefined;
      return refuse(
        !authorized()
          ? "credit-unavailable"
          : code && PHONE_SETUP_CODES.has(code)
            ? "phone-setup"
            : "unavailable",
      );
    } finally {
      if (prepared && !started) await this.stopAutoDrive();
    }
  }
  private async runSearch(query: string, preferences: CarDestinations, generation: number) {
    const controller = new AbortController();
    this.search = controller;
    try {
      // Rank places near the car first, as the phone search does.
      const near = this.autoDrive
        ? AUTO_DRIVE_ORIGIN
        : ((
            await createLocationDriver()
              .getCurrentFix({ accuracy: "balanced", maxAgeMs: 300000, timeoutMs: 2000 })
              .catch(() => null)
          )?.coords ?? null);
      if (generation !== this.searchGeneration || !this.connected) return;
      // The phone search's request, through the shared client (errors, abort, timeout).
      const places = await fetchGeocode(
        { q: query, lang: preferences.locale, proximity: near, limit: 10 },
        createNativeApiClient(this.apiOrigin),
        { signal: controller.signal, timeoutMs: 15000 },
      );
      const results = nativeGeocodeResponseSchema
        .parse(places)
        .flatMap((place, index) => {
          const credit = carRowCredit(place, ["label"], preferences.locale);
          const result = carDestinationSchema.safeParse({
            id: place.id ?? `search-${index}`,
            label: place.label.slice(0, 160),
            coordinates: place.coordinates,
          });
          return result.success
            ? [credit === null ? { credit } : { destination: result.data, credit }]
            : [];
        })
        .slice(0, 10);
      if (generation === this.searchGeneration && this.connected)
        await this.native.result(JSON.stringify({ results }));
    } catch (error) {
      if (generation === this.searchGeneration && this.connected)
        await this.native.result(
          JSON.stringify({
            error: isUpdateRequired(error) ? "update-required" : "search-unavailable",
          }),
        );
    }
  }
}
