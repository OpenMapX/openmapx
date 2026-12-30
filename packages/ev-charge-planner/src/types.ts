import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { ContributingRecord } from "@openmapx/mobility-core/contributors";

export type { EvVehicleSpec } from "@openmapx/core";

import type {
  BoundingBox,
  ConnectorStandard,
  EvVehicleSpec,
  LngLat,
  Route,
  TariffPrice,
} from "@openmapx/core";
import type { ChargingSite, Evse } from "@openmapx/mobility-core/ev-charging";

export interface MatrixCell extends ContributingRecord {
  seconds: number;
  km: number;
}
/** No charger source answered for a corridor window, so whether it has chargers is unknown. */
export class ChargerSourcesUnavailableError extends Error {
  constructor() {
    super("no charger source answered");
    this.name = "ChargerSourcesUnavailableError";
  }
}

export interface PlanCallbacks {
  /**
   * Charging sites in one window, split into two boxes at the date line. Rejects with
   * `ChargerSourcesUnavailableError` when no charger source answered for the
   * window, which the plan reports apart from a window that has no chargers;
   * any other rejection fails the plan.
   */
  requestCorridorChargers(boxes: readonly BoundingBox[]): Promise<ChargingSite[]>;
  /** Time/distance matrix. Returns rows[s][t]; null cell = unreachable. */
  requestMatrix(sources: LngLat[], targets: LngLat[]): Promise<(MatrixCell | null)[][]>;
  /**
   * Whether a site's `openingHours` have it open all the time between two
   * instants, in the site's local time; undefined when they do not say.
   * Without it the plan goes by the site's stated exceptions only.
   */
  isOpenThroughout?(site: ChargingSite, from: Date, until: Date): Promise<boolean | undefined>;
}
export interface PlanInput {
  route: Route;
  vehicle: EvVehicleSpec;
  socStartKwh: number;
  socArrivalMinKwh: number;
  socTargetKwh: number; // user preference (may exceed taper)
  ambientTempC: number;
  /** Request time: live occupancy only says something about stops reached soon after it. */
  nowMs: number;
  /** When the trip starts (the requested departure, else now): stop arrival times, and so tariffs, count from it. */
  tripStartMs: number;
  preferredNetworkKeys?: Set<string>; // normalizeOperator keys to favour (default: none)
  avoidedNetworkKeys?: Set<string>; // normalizeOperator keys to de-prioritise
  exclusiveNetworkKeys?: Set<string>; // hard whitelist (set = only these operators)
  costWeight?: number; // 0 = ignore price, 1 = default weight (from preferCheaper)
}
export type PlanWarning =
  | { kind: "unreachable"; afterStopIndex: number }
  | { kind: "tight-margin"; legIndex: number }
  | { kind: "below-reserve" }
  | { kind: "no-charger-data" }
  | { kind: "charger-sources-unavailable" }
  | { kind: "no-allowed-network"; afterStopIndex: number }; // the exclusive filter left nothing

/** The modelled price of one charging session, and the tariff it was costed on. */
export interface SessionCost {
  amount: number;
  currency: string;
  tariffId: string;
  /** The costed tariff's type as published (e.g. `ad_hoc`, `profile_cheap`); absent when unstated. */
  tariffType?: string;
  /** The costed tariff's main price, e.g. 0.39 EUR per kWh; the client formats it in its locale. */
  price: TariffPrice;
  /** Whether the tariff can add a congestion fee, which `amount` leaves out, if the site is busy. */
  mayAddCongestionFee?: true;
}

export interface PlannedStop {
  /** Receipts for the selected approach matrix cells used by this model, including earlier stop timing. */
  matrixContributors?: Attribution[];
  site: ChargingSite;
  /** The charge point the session is planned on. */
  evse: Evse;
  connector: ConnectorStandard;
  /** Exact raw connector retained by selection, for provenance projection. */
  connectorKey?: string;
  /** Whether only customers of the place may use the charge point. */
  customersOnly: boolean;
  powerKw: number;
  coordinates: LngLat;
  arriveSocKwh: number;
  departSocKwh: number;
  chargeSeconds: number;
  addedKwh: number;
  estimatedCost?: SessionCost;
  /** Whether the charger is closed at some time of the session, which the final route can move. */
  mayBeClosed?: boolean;
}
export interface ChargePlan {
  stops: PlannedStop[];
  warnings: PlanWarning[];
  totalChargeSeconds: number;
  totalEnergyKwh: number;
  /** The charge left at the destination on the final route; absent when the plan ends before it. */
  arrivalSocKwh?: number;
}
