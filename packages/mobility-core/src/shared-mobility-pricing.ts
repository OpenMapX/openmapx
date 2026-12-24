import type { PricingDetail } from "./types/shared-mobility.js";

interface PricingSegment {
  rate?: number | null;
  /** Kilometres or minutes after which the rate is charged again; 0 charges it once. */
  interval?: number | null;
}

/** The rate for one kilometre or minute, if the segment charges any. */
function unitRate(segment: PricingSegment | null | undefined): number | undefined {
  if (!segment?.rate || !segment.interval) return undefined;
  const rate = segment.rate / segment.interval;
  return rate > 0 ? rate : undefined;
}

/** What the segment charges once per ride. */
function onceRate(segment: PricingSegment | null | undefined): number {
  return segment?.interval === 0 ? Math.max(0, segment.rate ?? 0) : 0;
}

/** What a GBFS pricing plan charges, as a flat price and rates per kilometre and hour. */
export function planRates(plan: {
  price?: number | null;
  perKmPricing?: PricingSegment[] | null;
  perMinPricing?: PricingSegment[] | null;
}): Pick<PricingDetail, "flatRate" | "perKmRate" | "perHourRate"> {
  const perKm = plan.perKmPricing?.[0];
  const perMinute = plan.perMinPricing?.[0];
  const perKmRate = unitRate(perKm);
  const perMinuteRate = unitRate(perMinute);
  const flatRate = Math.max(0, plan.price ?? 0) + onceRate(perKm) + onceRate(perMinute);
  return {
    flatRate: flatRate || undefined,
    perKmRate,
    perHourRate: perMinuteRate && perMinuteRate * 60,
  };
}

/**
 * The unit written after an amount in a station's pricing summary. The summary
 * is built once per system for every reader, so it cannot be localized here:
 * euro keeps its sign, other ISO 4217 codes are written as the code. A missing
 * value is euro, as gbfs-client already assumes; any other non-code value is
 * written as the feed sent it.
 */
function priceUnit(currency: string | undefined): string {
  const raw = currency?.trim() ?? "";
  const code = raw.toUpperCase();
  if (code === "" || code === "EUR") return "€";
  return /^[A-Z]{3}$/.test(code) ? code : raw;
}

/** What a ride of 15 minutes over 3 kilometres costs on a plan. */
function shortRideCost({ flatRate = 0, perKmRate = 0, perHourRate = 0 }: PricingDetail): number {
  return flatRate + perKmRate * 3 + perHourRate / 4;
}

/**
 * The compact price shown for a station: that of the plan on which a short ride
 * costs least. It always describes a single plan. The lowest unlock fee of one
 * and the lowest hourly rate of another add up to a price nobody can get.
 */
export function pricingSummary(plans: readonly PricingDetail[]): string | undefined {
  const [cheapest] = plans
    .filter((plan) => plan.flatRate || plan.perKmRate || plan.perHourRate)
    .sort((a, b) => shortRideCost(a) - shortRideCost(b));
  if (!cheapest) return undefined;
  const unit = priceUnit(cheapest.currency);
  return [
    [cheapest.flatRate, ""],
    [cheapest.perKmRate, "/km"],
    [cheapest.perHourRate, "/h"],
  ]
    .flatMap(([amount, per]) =>
      typeof amount === "number" ? `${amount.toFixed(2)} ${unit}${per}` : [],
    )
    .join(" + ");
}
