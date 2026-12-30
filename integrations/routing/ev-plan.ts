import {
  type Attribution,
  type DirectionsResult,
  type EvVehicleSpec,
  matchesAnyOperator,
  normalizeOperator,
  type RoadConditionRouteImpact,
  type Route,
  type RoutingOptions,
} from "@openmapx/core";
import { openThroughout } from "@openmapx/core/server";
import {
  type ChargePlan,
  ChargerSourcesUnavailableError,
  DEFAULT_AMBIENT_TEMP_C,
  evsesLike,
  getVehiclePreset,
  type PlanCallbacks,
  type PlanInput,
  type PlannedStop,
  planCharges,
  planOnRoute,
} from "@openmapx/ev-charge-planner";
import {
  type ChargingSite,
  type ChargingSiteProvider,
  type ChargingSiteQuery,
  createSiteOrchestrator,
  type HostIntegrationContext,
  type SiteOrchestrator,
  toBBox,
} from "@openmapx/integration-framework";
import {
  captureFieldContributors,
  contributorsForField,
  contributorsForRecordFields,
  contributorsForRecords,
  snapshotContributors,
  withContributors,
} from "@openmapx/mobility-core/contributors";
import { availabilityOf, freshEvseStatusSelection } from "@openmapx/mobility-core/ev-charging";
import { applyClosureExclusions, resolveTravelInstant } from "./closure-exclusions.js";
import {
  avoidPlannedClosures,
  MAX_ROUTE_CLOSURE_PLANS,
  type PlannedClosureOutcome,
  plannedClosureImpact,
  type TripClosures,
  tripClosures,
} from "./planned-closures.js";
import { roadConditionImpactForRequest } from "./road-condition-routing.js";
import { verifyRouteTraffic } from "./traffic-application.js";

/** Upper bound on the sites one corridor window asks a provider for. */
const MAX_SITES_PER_WINDOW = 8000;

/**
 * The engine found no route between the trip's ends. It is an answer, not an
 * outage: the route handler asks the next engine and, when none routes the
 * trip, answers an empty plan.
 */
export class EvNoRouteError extends Error {
  constructor(
    readonly provider: string,
    readonly roadConditionImpact: RoadConditionRouteImpact | undefined,
  ) {
    super("No route between the trip's ends");
    this.name = "EvNoRouteError";
  }
}

export interface EvPlanArgs {
  waypoints: [number, number][];
  vehicleId?: string;
  vehicle?: EvVehicleSpec;
  socStartPct: number;
  socArrivalMinPct?: number;
  socTargetPct?: number;
  ambientTempC?: number;
  departAt?: string;
  avoidClosures?: boolean;
  avoidTolls?: boolean;
  avoidHighways?: boolean;
  avoidFerries?: boolean;
  preferredNetworks?: string[]; // operator display names
  avoidedNetworks?: string[];
  exclusiveNetworks?: boolean; // treat preferredNetworks as a hard whitelist
  preferCheaper?: boolean; // default true
  homePricePerKwh?: number; // home tariff for the trip-cost estimate
  homeCurrency?: string;
  units?: "metric" | "imperial";
  lang?: string;
}

interface EvRoutingProvider {
  supportsExclusions?: boolean;
  supportsDirectedExclusions?: boolean;
  getRoute(
    waypoints: [number, number][],
    mode: "driving",
    options?: RoutingOptions,
  ): Promise<DirectionsResult>;
  getMatrix?(
    sources: [number, number][],
    targets: [number, number][],
    opts?: { mode?: "driving" },
  ): Promise<({ seconds: number; km: number } | null)[][]>;
}

/** A single `getRoutingProviders` resolution: provider + its owning integration id. */
export interface ResolvedRoutingProvider {
  integrationId: string;
  provider: EvRoutingProvider;
}

type ChargingSites = SiteOrchestrator<ChargingSiteProvider, ChargingSite, ChargingSiteQuery>;

const chargingSitesByContext = new WeakMap<HostIntegrationContext, ChargingSites>();

/**
 * Every `charging-sites` provider behind one search. The operator's
 * disallowed sources are pushed into each provider's query and filtered again
 * on each site's sources; a failing provider makes the answer partial. One
 * orchestrator serves every plan of an integration, so a failing provider is
 * logged once per outage rather than once per plan.
 */
function chargingSites(ctx: HostIntegrationContext): ChargingSites {
  let sites = chargingSitesByContext.get(ctx);
  if (!sites) {
    sites = createSiteOrchestrator<ChargingSiteProvider, ChargingSite, ChargingSiteQuery>(ctx, {
      domain: "charging-sites",
      logPrefix: "ev-plan",
      search: { name: "searchSites", run: (p, bbox, query) => p.searchSites(bbox, query) },
      get: { name: "getSite", run: (p, id, query) => p.getSite(id, query) },
    });
    chargingSitesByContext.set(ctx, sites);
  }
  return sites;
}

/**
 * A stop's credits as the charger place card shows them. Their links come
 * from upstream data, so only http(s) ones are kept.
 */
function stopCredits(site: ChargingSite): Attribution[] {
  return snapshotContributors(site.attributions);
}

/** The free charge points among those the vehicle could use like the one a stop is planned on. */
const stopAvailability = ({ site, evse }: PlannedStop, vehicle: EvVehicleSpec) =>
  availabilityOf({ ...site, evses: evsesLike(site, evse, vehicle) });

const runsEmpty = (plan: ChargePlan) => plan.warnings.some(({ kind }) => kind === "unreachable");

/** Match routeEnergyKwh's actual branch; route.distance is not read by that model. */
function energyContributors(route: Route) {
  return contributorsForRecordFields(
    route,
    route.elevation && route.elevation.length >= 2 && route.elevationInterval
      ? ["elevation", "elevationInterval"]
      : ["geometry"],
  );
}

/** Project actual selected charger/model inputs onto the normalized stop DTO. */
function stopContributorFields(stop: PlannedStop, route: Route, vehicle: EvVehicleSpec) {
  const site = withContributors(stop.site, stop.site.contributors ?? stop.site.attributions);
  const fields: Record<string, ReturnType<typeof snapshotContributors>> = {};
  for (const key of ["id", "name", "coordinates"])
    Object.assign(fields, captureFieldContributors(site, key, `station.${key}`));
  fields.operator = contributorsForField(site, "operator.name");
  const evseIndex = site.evses.findIndex((item) => item.key === stop.evse.key);
  if (stop.customersOnly) {
    fields.customersOnly = contributorsForField(
      site,
      site.audience === "customers" ? "audience" : `evses.${evseIndex}.parkingRestrictions`,
    );
  }
  if (stop.mayBeClosed) {
    fields.mayBeClosed = contributorsForRecordFields(site, [
      "openingHours",
      "openingHoursExceptions",
    ]);
  }
  const connectorIndex = stop.evse.connectors.findIndex((item) => item.key === stop.connectorKey);
  const connector =
    evseIndex >= 0 && connectorIndex >= 0
      ? contributorsForField(site, `evses.${evseIndex}.connectors.${connectorIndex}`)
      : [];
  fields.connector = snapshotContributors(connector);
  fields.powerKw = snapshotContributors(connector);
  if (stopAvailability(stop, vehicle)) {
    const counted = evsesLike(site, stop.evse, vehicle);
    fields.availability = snapshotContributors(
      ...site.evses.flatMap((evse, index) => {
        const used = counted.find(({ key }) => key === evse.key);
        const selected = used && freshEvseStatusSelection(used);
        if (!selected) return [];
        const connector =
          selected.connectorIndex === undefined
            ? undefined
            : used.connectors[selected.connectorIndex];
        const prefix = connector
          ? `evses.${index}.connectors.${evse.connectors.indexOf(connector)}`
          : `evses.${index}`;
        return [
          contributorsForRecordFields(site, [
            `${prefix}.status`,
            `${prefix}.stale`,
            `evses.${index}.quantity`,
            ...(selected.at ? [`${prefix}.statusAt`] : []),
          ]),
        ];
      }),
    );
  }
  const model = snapshotContributors(
    contributorsForField(site, "coordinates"),
    snapshotContributors(contributorsForField(route, "geometry"), energyContributors(route)),
    // The way to it: from the matrix, or once the final route is known from its legs.
    ...(stop.matrixContributors
      ? [stop.matrixContributors]
      : route.legs.map((leg) => contributorsForRecordFields(leg, ["distance", "duration"]))),
  );
  for (const field of ["arriveSocPct", "departSocPct", "addedKwh"])
    fields[field] = snapshotContributors(model);
  fields.chargeSeconds = snapshotContributors(model, connector);
  if (stop.estimatedCost) {
    const index = site.tariffs.findIndex((item) => item.id === stop.estimatedCost?.tariffId);
    const tariff = index >= 0 ? contributorsForField(site, `tariffs.${index}`) : [];
    fields.tariffPrice = snapshotContributors(tariff);
    fields.estimatedCost = snapshotContributors(
      model,
      connector,
      tariff,
      contributorsForField(route, "duration"),
    );
    if (stop.estimatedCost.mayAddCongestionFee)
      fields.mayAddCongestionFee = snapshotContributors(fields.estimatedCost);
  }
  return fields;
}

const MAX_CACHED_CURRENCIES = 256;
let activeNumberFormat: typeof Intl.NumberFormat | undefined;
const currencyFractionDigits = new Map<string, number>();

function minorUnitDigits(currency: string): number {
  const ctor = Intl.NumberFormat;
  if (ctor !== activeNumberFormat) {
    currencyFractionDigits.clear();
    activeNumberFormat = ctor;
  }
  const cached = currencyFractionDigits.get(currency);
  if (cached !== undefined) {
    if (currencyFractionDigits.size >= MAX_CACHED_CURRENCIES) {
      currencyFractionDigits.delete(currency);
      currencyFractionDigits.set(currency, cached);
    }
    return cached;
  }
  try {
    const digits =
      new ctor("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    if (currencyFractionDigits.size >= MAX_CACHED_CURRENCIES) {
      const oldest = currencyFractionDigits.keys().next().value;
      if (oldest !== undefined) currencyFractionDigits.delete(oldest);
    }
    currencyFractionDigits.set(currency, digits);
    return digits;
  } catch {
    // An unknown currency code keeps two digits.
    return 2;
  }
}

/** An amount rounded to its currency's minor unit (cents, or none for yen). */
function roundToMinorUnit(amount: number, currency: string): number {
  const scale = 10 ** minorUnitDigits(currency);
  return Math.round(amount * scale) / scale;
}

/** The charging at a route's stops: as estimated, and as it goes on a route through them. */
interface ChargingOnRoute {
  estimate: ChargePlan;
  onRoute: (route: Route) => Promise<ChargePlan>;
}

/** The route to go by, the charging on it and what its own check for closures came to. */
interface PlannedRoute {
  route: Route;
  charge?: ChargePlan;
  closures?: PlannedClosureOutcome;
}

/**
 * Orchestrate an EV charge-plan: base route → `planCharges` (with
 * corridor-charger + matrix callbacks) → re-route through the chosen stops →
 * assemble the response the `POST /directions/ev` route sends back.
 */
export async function runEvPlan(
  ctx: HostIntegrationContext,
  getRoutingProviders: (
    mode: "driving",
    o: { requireTimeAware: boolean },
  ) => ResolvedRoutingProvider[],
  args: EvPlanArgs,
  closures: TripClosures = tripClosures(),
) {
  const vehicle = args.vehicle ?? (args.vehicleId ? getVehiclePreset(args.vehicleId) : null);
  if (!vehicle) throw Object.assign(new Error("unknown or missing vehicle"), { status: 400 });

  const requireTimeAware = Boolean(args.departAt);
  const closureAt = resolveTravelInstant(args.waypoints, args.departAt, undefined);
  const { exclusions, hasExclusions, exclusionsHash, roadConditionImpact, localAccess } =
    await applyClosureExclusions(
      ctx,
      args.waypoints,
      Boolean(args.avoidClosures),
      closureAt,
      "driving",
    );
  const resolved = getRoutingProviders("driving", { requireTimeAware }).find(
    (entry) => !hasExclusions || entry.provider.supportsExclusions === true,
  );
  const routingProvider = resolved?.provider;
  if (!routingProvider) {
    throw Object.assign(
      new Error(
        hasExclusions ? "no routing provider supports closure exclusions" : "no routing provider",
      ),
      { status: 503 },
    );
  }
  // Built once and threaded into BOTH getRoute calls below by reference:
  // the base route and the re-route through the chosen stops must honour the
  // same avoid flags + closure exclusions, or the re-route could silently
  // detour back through a closed segment the base route avoided.
  const routingOpts = {
    avoidHighways: !!args.avoidHighways,
    avoidTolls: !!args.avoidTolls,
    avoidFerries: !!args.avoidFerries,
    units: args.units ?? "metric",
    lang: args.lang,
    departAt: args.departAt,
    useLiveTraffic: !closureAt,
    ...(hasExclusions && {
      excludeLocations: exclusions.points,
      excludePolygons: exclusions.polygons,
    }),
    // The leg that starts now may leave the trip's origin on a road open to local access.
    ...(!closureAt &&
      localAccess?.plan.origin && { localAccess: { origin: localAccess.plan.origin } }),
  };

  // Engine application proof belongs to the final route request, so plans
  // requiring road-condition assessment cannot reuse an earlier response.
  const responseRoadConditionImpact = roadConditionImpactForRequest(
    roadConditionImpact,
    !closureAt,
    [...(closureAt ? ["unsupported_future_shared_traffic"] : []), "ev_matrix_unprotected"],
  );
  const startMs = closureAt?.getTime() ?? Date.now();
  /**
   * The route through `waypoints`, planned around the closures in force when
   * each leg starts. Charging at the stops of `charging` delays the later legs,
   * by the time it takes on that very route, and is no part of its duration.
   */
  const routeThrough = async (
    waypoints: [number, number][],
    { charging, keepPlans }: { charging?: ChargingOnRoute; keepPlans?: number },
  ): Promise<PlannedRoute | undefined> => {
    const dwellSeconds = ({ stops }: ChargePlan) => [
      0,
      ...stops.map((stop) => Math.round(stop.chargeSeconds)),
      0,
    ];
    let expected = charging?.estimate;
    // getRoute returns a DirectionsResult; the planner needs the active Route.
    const plan = async (
      options: RoutingOptions,
    ): Promise<{ routes: Route[]; charge?: ChargePlan }> => {
      const answer = await routingProvider.getRoute(waypoints, "driving", {
        ...options,
        ...(expected && { dwellSeconds: dwellSeconds(expected) }),
      });
      const active = answer.routes[answer.activeRouteIndex] ?? answer.routes[0];
      if (!active || !charging) return { routes: active ? [active] : [] };
      const drive = active.legs.reduce((sum, leg) => sum + leg.duration, 0);
      const route = drive ? { ...active, duration: drive } : active;
      expected = await charging.onRoute(route);
      return { routes: [route], charge: expected };
    };
    const first = await plan(routingOpts);
    const [firstRoute] = first.routes;
    if (!firstRoute) return undefined;
    if (!args.avoidClosures) return { route: firstRoute, charge: first.charge };
    const { result, outcome } = await avoidPlannedClosures(
      ctx,
      {
        first,
        waypoints,
        parts: ({ routes: [route], charge }) => {
          const legs = waypoints.length === 2 && route ? [route] : (route?.legs ?? []);
          if (legs.length !== waypoints.length - 1) return null;
          let departureMs = startMs;
          return legs.flatMap((leg, index) => {
            const at = new Date(departureMs);
            departureMs += (leg.duration + (charge?.stops[index]?.chargeSeconds ?? 0)) * 1000;
            return [
              {
                paths: [leg],
                at,
                live: index === 0 && !closureAt && Boolean(routingOpts.useLiveTraffic),
              },
            ];
          });
        },
        options: routingOpts,
        plan: async (around) => {
          if (!routingProvider.supportsDirectedExclusions)
            throw new Error("The engine cannot plan around these closures");
          return plan(around);
        },
        keepPlans,
      },
      closures,
    );
    const [route = firstRoute] = result.routes;
    return { route, charge: result.charge, closures: outcome };
  };
  const ttl = 0;
  const buildPlan = async () => {
    // The route through the chargers may still need plans of its own.
    const base = await routeThrough(args.waypoints, { keepPlans: MAX_ROUTE_CLOSURE_PLANS });
    if (!base) {
      // The engine connected no route between the ends. That is an answer, as
      // it is for plain directions: the caller may still ask another engine,
      // and a client shows "no route" rather than an outage.
      throw new EvNoRouteError(
        resolved.integrationId,
        await verifyRouteTraffic(ctx, [], responseRoadConditionImpact, resolved.integrationId),
      );
    }

    const { route: baseRoute } = base;
    const sites = chargingSites(ctx);
    let partialChargerData = false;
    let straightLineDistances = false;
    const nowMs = Date.now();

    const socStartKwh = (args.socStartPct / 100) * vehicle.batteryKwh;
    const socArrivalMinKwh = ((args.socArrivalMinPct ?? 10) / 100) * vehicle.batteryKwh;
    const socTargetKwh = ((args.socTargetPct ?? 80) / 100) * vehicle.batteryKwh;

    // Normalise the user's network preferences into match keys once.
    const preferredNetworkKeys = new Set(
      (args.preferredNetworks ?? []).map(normalizeOperator).filter(Boolean),
    );
    const avoidedNetworkKeys = new Set(
      (args.avoidedNetworks ?? []).map(normalizeOperator).filter(Boolean),
    );
    const exclusiveNetworkKeys = args.exclusiveNetworks ? preferredNetworkKeys : undefined; // hard whitelist
    const costWeight = args.preferCheaper === false ? 0 : 1;

    const planInput: PlanInput = {
      route: baseRoute,
      vehicle,
      socStartKwh,
      socArrivalMinKwh,
      socTargetKwh,
      ambientTempC: args.ambientTempC ?? DEFAULT_AMBIENT_TEMP_C,
      nowMs,
      tripStartMs: startMs,
      preferredNetworkKeys,
      avoidedNetworkKeys,
      exclusiveNetworkKeys,
      costWeight,
    };
    const isOpenThroughout: PlanCallbacks["isOpenThroughout"] = (site, from, until) => {
      const { openingHours, coordinates, country, timeZone } = site;
      const [lon, lat] = coordinates;
      const place = { lat, lon, countryCode: country, timeZone };
      return openThroughout(openingHours, from, until, place);
    };
    const estimate = await planCharges(planInput, {
      async requestCorridorChargers(boxes) {
        const maxSites = MAX_SITES_PER_WINDOW / boxes.length;
        const answers = await Promise.all(
          boxes.map((box) => sites.search(toBBox(box), { maxSites })),
        );
        const found = answers.flatMap((answer) => answer.sites);
        const partial = answers.some((answer) => answer.partial);
        if (partial) partialChargerData = true;
        // An empty answer that is partial (a source failed, or answered for
        // part of the area only) is no evidence that the window has no chargers.
        if (partial && found.length === 0) {
          throw new ChargerSourcesUnavailableError();
        }
        return found;
      },
      async requestMatrix(sources, targets) {
        // An engine that failed once is not asked again for this plan.
        if (!straightLineDistances && typeof routingProvider.getMatrix === "function") {
          try {
            return await routingProvider.getMatrix(sources, targets, { mode: "driving" });
          } catch (e) {
            ctx.log.warn("[ev] matrix failed; using great-circle", e as Error);
          }
        }
        straightLineDistances = true;
        return greatCircleMatrix(sources, targets);
      },
      isOpenThroughout,
    });

    // Re-route with inserted stops (same closure/avoid opts), if any.
    //
    // A trip has two ends and no stops of its own: the endpoint refuses any,
    // and the web app hides the control that adds one. Placing the charging
    // stops among them would need to know where on the route each one lies.
    //
    // `planCharges` estimates the way to each charger from the BASE route and
    // the matrix; the route through the chosen stops says what it really takes.
    const onRoute = (route: Route, plan = estimate) =>
      planOnRoute(plan, { ...planInput, route }, isOpenThroughout);
    let chosen: PlannedRoute | undefined = base;
    if (estimate.stops.length > 0) {
      const origin = args.waypoints[0];
      const destination = args.waypoints.at(-1);
      if (!origin || !destination) throw new Error("EV routing needs an origin and a destination");
      const wps: [number, number][] = [
        origin,
        ...estimate.stops.map((s) => s.coordinates),
        destination,
      ];
      chosen = await routeThrough(wps, { charging: { estimate, onRoute } });
      if (!chosen || (chosen.charge && runsEmpty(chosen.charge))) {
        // A stop planned to keep the reserve may be inaccessible or too far
        // off the route. Keep the original route only if the car can finish it.
        const direct = await onRoute(baseRoute, { ...estimate, stops: [], totalChargeSeconds: 0 });
        if (direct.arrivalSocKwh !== undefined) chosen = { ...base, charge: direct };
      }
      if (!chosen) throw new Error("Routing via the charging stops returned no route");
    }

    const plan = chosen.charge ?? (await onRoute(baseRoute));
    const { route: finalRoute, closures: closureOutcome } = chosen;
    const { arrivalSocKwh } = plan;
    // The route the sessions were worked out on: the base route when the final one lacks legs.
    const sessionRoute = plan.stops === estimate.stops ? baseRoute : finalRoute;
    const creditsOf = (stop: PlannedStop) => stopContributorFields(stop, sessionRoute, vehicle);

    // On an unfinished plan the missing energy cannot be billed as a charge at home.
    const tripCost = plan.warnings.some(
      ({ kind }) => kind === "unreachable" || kind === "no-allowed-network",
    )
      ? null
      : estimateTripCost(plan, args.homePricePerKwh, args.homeCurrency);
    const trafficImpact = await verifyRouteTraffic(
      ctx,
      [finalRoute],
      responseRoadConditionImpact,
      resolved.integrationId,
    );

    return {
      routes: [finalRoute],
      activeRouteIndex: 0,
      waypoints: args.waypoints,
      provider: resolved.integrationId,
      roadConditionImpact: closureOutcome
        ? plannedClosureImpact(trafficImpact, closureOutcome)
        : trafficImpact,
      stops: plan.stops.map((s) => {
        const fieldContributors = creditsOf(s);
        return {
          fieldContributors,
          contributors: contributorsForRecords(
            Object.values(fieldContributors).map((contributors) => ({ contributors })),
          ),
          station: {
            id: s.site.id,
            name: s.site.name,
            coordinates: s.site.coordinates,
            contributors:
              s.site.fieldContributors === undefined
                ? snapshotContributors(s.site.contributors ?? s.site.attributions)
                : contributorsForRecordFields(s.site, ["id", "name", "coordinates"]),
            ...(s.site.fieldContributors === undefined
              ? {}
              : {
                  fieldContributors: {
                    ...captureFieldContributors(s.site, "id"),
                    ...captureFieldContributors(s.site, "name"),
                    ...captureFieldContributors(s.site, "coordinates"),
                  },
                }),
          },
          connector: s.connector,
          powerKw: s.powerKw,
          operator: s.site.operator?.name,
          ...(s.customersOnly ? { customersOnly: true as const } : {}),
          ...(s.mayBeClosed ? { mayBeClosed: true as const } : {}),
          isPreferredNetwork: matchesAnyOperator(
            normalizeOperator(s.site.operator?.name),
            preferredNetworkKeys,
          ),
          arriveSocPct: Math.round((s.arriveSocKwh / vehicle.batteryKwh) * 100),
          departSocPct: Math.round((s.departSocKwh / vehicle.batteryKwh) * 100),
          chargeSeconds: Math.round(s.chargeSeconds),
          addedKwh: Math.round(s.addedKwh * 10) / 10,
          availability: stopAvailability(s, vehicle),
          tariffPrice: s.estimatedCost?.price,
          ...(isContractTariff(s.estimatedCost?.tariffType)
            ? { contractTariff: true as const }
            : {}),
          estimatedCost: s.estimatedCost && {
            amount: roundToMinorUnit(s.estimatedCost.amount, s.estimatedCost.currency),
            currency: s.estimatedCost.currency,
          },
          ...(s.estimatedCost?.mayAddCongestionFee ? { mayAddCongestionFee: true as const } : {}),
          attributions: stopCredits(s.site),
        };
      }),
      totals: {
        contributors: snapshotContributors(
          contributorsForField(finalRoute, "duration"),
          energyContributors(finalRoute),
          ...plan.stops.map((stop) =>
            contributorsForRecordFields({ fieldContributors: creditsOf(stop) }, [
              "chargeSeconds",
              "estimatedCost",
            ]),
          ),
        ),
        fieldContributors: {
          driveSeconds: contributorsForField(finalRoute, "duration"),
          chargeSeconds: snapshotContributors(
            ...plan.stops.map((stop) => creditsOf(stop).chargeSeconds ?? []),
          ),
          energyKwh: energyContributors(finalRoute),
          ...(arrivalSocKwh !== undefined
            ? {
                arrivalSocPct: snapshotContributors(
                  energyContributors(finalRoute),
                  ...plan.stops.slice(-1).map((stop) => creditsOf(stop).departSocPct ?? []),
                ),
              }
            : {}),
          ...(tripCost
            ? {
                estimatedCost: snapshotContributors(
                  energyContributors(finalRoute),
                  ...plan.stops.map((stop) =>
                    contributorsForRecordFields({ fieldContributors: creditsOf(stop) }, [
                      "addedKwh",
                      "estimatedCost",
                    ]),
                  ),
                ),
              }
            : {}),
        },
        driveSeconds: Math.round(finalRoute.duration),
        chargeSeconds: Math.round(plan.totalChargeSeconds),
        energyKwh: Math.round(plan.totalEnergyKwh * 10) / 10,
        ...(arrivalSocKwh !== undefined
          ? { arrivalSocPct: Math.round((arrivalSocKwh / vehicle.batteryKwh) * 100) }
          : {}),
        ambientTempC: planInput.ambientTempC,
        ...(tripCost ? { estimatedCost: tripCost } : {}),
      },
      warnings: [
        ...plan.warnings,
        ...(partialChargerData ? [{ kind: "partial-charger-data" } as const] : []),
        ...(straightLineDistances ? [{ kind: "straight-line-distances" } as const] : []),
      ],
    };
  };
  return ttl > 0
    ? ctx.cache.withCache(evPlanCacheKey(args, vehicle, exclusionsHash), ttl, buildPlan)
    : buildPlan();
}

/** A stated tariff type other than ad hoc: a member, roaming or profile rate. */
function isContractTariff(type: string | undefined): boolean {
  return type !== undefined && type !== "ad_hoc";
}

/** Deterministic cache key: rounded waypoints + vehicle + bucketed inputs. */
function evPlanCacheKey(
  args: EvPlanArgs,
  vehicle: EvVehicleSpec,
  exclusionsHash: string | null,
): string {
  const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
  const bucket5 = (n: number) => Math.round(n / 5) * 5;
  return JSON.stringify({
    k: "ev-directions",
    wps: args.waypoints.map(([lng, lat]) => [round(lng), round(lat)]),
    veh: vehicle, // the RESOLVED spec (matches runEvPlan's args.vehicle ?? preset precedence)
    units: args.units ?? "metric",
    lang: args.lang ?? "en",
    soc0: bucket5(args.socStartPct),
    socMin: args.socArrivalMinPct ?? 10,
    socT: args.socTargetPct ?? 80,
    temp: bucket5(args.ambientTempC ?? DEFAULT_AMBIENT_TEMP_C),
    departAt: args.departAt ?? null,
    avoid: [!!args.avoidTolls, !!args.avoidHighways, !!args.avoidFerries, !!args.avoidClosures],
    pref: (args.preferredNetworks ?? []).map(normalizeOperator).filter(Boolean).sort(),
    avoidNet: (args.avoidedNetworks ?? []).map(normalizeOperator).filter(Boolean).sort(),
    onlyNet: args.exclusiveNetworks === true,
    cheap: args.preferCheaper !== false,
    home: [args.homePricePerKwh ?? null, args.homeCurrency ?? null],
    excl: exclusionsHash,
  });
}

/**
 * A trip needs a home price and a price for every charging stop. Keep the
 * public charges in their own currencies, with a separate total for each.
 */
function estimateTripCost(
  plan: {
    stops: { addedKwh: number; estimatedCost?: { amount: number; currency: string } }[];
    totalEnergyKwh: number;
  },
  homePricePerKwh: number | undefined,
  homeCurrency: string | undefined,
): {
  amount: number;
  currency: string;
  homeKwh: number;
  publicKwh: number;
  otherCurrencies?: { currency: string; amount: number }[];
} | null {
  if (homePricePerKwh == null || !homeCurrency) return null;
  // The home/public split below only holds when every planned stop is priced:
  // whatever is left after subtracting public energy is then genuinely the
  // energy the trip started with. A stop without tariff data would instead be
  // billed at the home rate, which both understates the trip badly and claims
  // an impossible amount was charged at home. Many networks publish no tariffs,
  // so report no cost at all rather than an invented one.
  if (plan.stops.some((s) => !s.estimatedCost)) return null;
  let pricedKwh = 0;
  let homeCurrencyPublicCost = 0;
  const foreign = new Map<string, number>();
  for (const s of plan.stops) {
    if (!s.estimatedCost) continue;
    pricedKwh += s.addedKwh;
    if (s.estimatedCost.currency === homeCurrency) {
      homeCurrencyPublicCost += s.estimatedCost.amount;
    } else {
      foreign.set(
        s.estimatedCost.currency,
        (foreign.get(s.estimatedCost.currency) ?? 0) + s.estimatedCost.amount,
      );
    }
  }
  const otherKwh = Math.max(0, plan.totalEnergyKwh - pricedKwh);
  const amount = otherKwh * homePricePerKwh + homeCurrencyPublicCost;
  const otherCurrencies = [...foreign.entries()]
    .map(([currency, amt]) => ({ currency, amount: roundToMinorUnit(amt, currency) }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
  return {
    amount: roundToMinorUnit(amount, homeCurrency),
    currency: homeCurrency,
    homeKwh: Math.round(otherKwh * 10) / 10,
    publicKwh: Math.round(pricedKwh * 10) / 10,
    ...(otherCurrencies.length ? { otherCurrencies } : {}),
  };
}

/** Great-circle fallback matrix, used when the routing engine's `/sources_to_targets` is unavailable. */
function greatCircleMatrix(sources: [number, number][], targets: [number, number][]) {
  const R = 6371;
  const KMH = 80;
  const km = (a: [number, number], b: [number, number]) => {
    const dLat = ((b[1] - a[1]) * Math.PI) / 180;
    const dLon = ((b[0] - a[0]) * Math.PI) / 180;
    const la1 = (a[1] * Math.PI) / 180;
    const la2 = (b[1] * Math.PI) / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  return sources.map((s) =>
    targets.map((t) => {
      const d = km(s, t);
      return { km: d, seconds: (d / KMH) * 3600 };
    }),
  );
}
