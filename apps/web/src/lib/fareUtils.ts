import { formatDecimal } from "@openmapx/core";
import type {
  FareProduct,
  TripFare,
  TripItinerary,
  TripLeg,
} from "@openmapx/mobility-core/transit";

export interface FareSummary {
  /** The price without a reduction, in second class. */
  amount: number;
  currency: string;
  /** The price for riders of other categories, such as children. */
  reduced: Array<{ name: string; amount: number }>;
  /** What the tickets can be bought with, such as cash or a transit card. */
  media: string[];
}

/**
 * The tickets a trip needs, each as the products a rider can choose from: one per
 * priced section, unless a transfer rule covers later sections with the first
 * one's ticket (`A_AB`) or all of them with a ticket of its own (`AB`).
 */
function neededTickets(fare: TripFare): FareProduct[][] {
  return fare.transfers.flatMap(({ rule, legProducts, transferProducts }) => {
    const sections = legProducts.map((choices) => choices.flat());
    const paid = rule === "AB" ? [] : rule === "A_AB" ? sections.slice(0, 1) : sections;
    return transferProducts?.length ? [...paid, transferProducts] : paid;
  });
}

/**
 * Whether a later part of the trip names a ticket again without a transfer rule.
 * Many sources leave the rules out, so the first one may well still be valid.
 */
function repeatsTicket(fare: TripFare): boolean {
  const names = fare.transfers.flatMap(({ legProducts }) => [
    ...new Set(legProducts.flat(2).map((product) => product.name)),
  ]);
  return new Set(names).size < names.length;
}

/**
 * What a ticket costs, or undefined when several prices could apply. A price that
 * only depends on how one pays is clear; the lowest one counts.
 */
function priceOf(products: readonly FareProduct[]): number | undefined {
  const prices = new Map<string | undefined, number>();
  for (const { amount, media } of products) {
    if ((prices.get(media?.name) ?? amount) !== amount) return undefined;
    prices.set(media?.name, amount);
  }
  const amounts = [...new Set(prices.values())];
  if (!amounts.length || (amounts.length > 1 && prices.has(undefined))) return undefined;
  return Math.min(...amounts);
}

/**
 * What a trip costs, when the planner knows one price for every ride. Prices for
 * only some of the rides, or several that could each apply, say nothing reliable.
 */
export function extractFareSummary({
  fare,
  legs,
}: Pick<TripItinerary, "fare" | "legs">): FareSummary | null {
  if (!fare || repeatsTicket(fare)) return null;
  const isUnpriced = ({ mode, fareTransferIndex }: TripLeg) =>
    mode !== "walking" &&
    mode !== "cycling" &&
    mode !== "driving" &&
    fareTransferIndex === undefined;
  if (legs.some(isUnpriced)) return null;
  const tickets = neededTickets(fare).map((products) =>
    products.filter((product) => product.travelClass !== "first"),
  );
  const [currency, ...otherCurrencies] = new Set(tickets.flat().map((product) => product.currency));
  if (!currency || otherCurrencies.length > 0) return null;

  const total = (isFor: (product: FareProduct) => boolean) =>
    tickets.reduce<number | undefined>((sum, products) => {
      const price = priceOf(products.filter(isFor));
      return sum === undefined || price === undefined ? undefined : sum + price;
    }, 0);
  const isStandard = (product: FareProduct) => product.riderCategory?.isDefault !== false;
  const amount = total(isStandard);
  if (amount === undefined) return null;

  const categories = new Set<string>();
  const media = new Set<string>();
  for (const products of tickets) {
    const price = priceOf(products.filter(isStandard));
    for (const product of products) {
      if (!isStandard(product)) categories.add(product.riderCategory?.name ?? "");
      else if (product.media?.name && product.amount === price) media.add(product.media.name);
    }
  }
  return {
    amount,
    currency,
    reduced: [...categories].flatMap((name) => {
      const price = total((product) => product.riderCategory?.name === name);
      return price === undefined ? [] : [{ name, amount: price }];
    }),
    media: [...media],
  };
}

export function formatFare(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${formatDecimal(amount, 2, locale)} ${currency}`;
  }
}
