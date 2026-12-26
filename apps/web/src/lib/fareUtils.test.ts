import type { FareProduct, TripFare, TripLeg } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { extractFareSummary, formatFare } from "./fareUtils";

type Transfer = TripFare["transfers"][number];

const ride = (fareTransferIndex?: number) => ({ mode: "bus", fareTransferIndex }) as TripLeg;
const walk = { mode: "walking" } as TripLeg;

const ticket = (name: string, amount: number, more: Partial<FareProduct> = {}): FareProduct => ({
  name,
  amount,
  currency: "EUR",
  ...more,
});

const paidWith = (name: string) => ({ media: { name, type: "NONE" } });
const rider = (name: string, isDefault: boolean) => ({ riderCategory: { name, isDefault } });

/** A trip that rides once per priced section. */
const trip = (...transfers: Transfer[]) => ({
  fare: { transfers },
  legs: [
    walk,
    ...transfers.flatMap((transfer, index) => transfer.legProducts.map(() => ride(index))),
    walk,
  ],
});

const amountOf = (...transfers: Transfer[]) => extractFareSummary(trip(...transfers))?.amount;

describe("extractFareSummary", () => {
  it("adds up the tickets for the rides of a trip", () => {
    expect(
      amountOf(
        { legProducts: [[[ticket("Metro", 2.55)]]] },
        { legProducts: [[[ticket("Bus", 2.05)]]] },
      ),
    ).toBeCloseTo(4.6);
  });

  it("counts the ways to buy a ticket once and names them", () => {
    const card = ticket("Fare", 2.9, paidWith("Card"));
    const cash = ticket("Fare", 2.9, paidWith("Cash"));
    expect(extractFareSummary(trip({ legProducts: [[[card], [cash]]] }))).toEqual({
      amount: 2.9,
      currency: "EUR",
      reduced: [],
      media: ["Card", "Cash"],
    });
  });

  it("takes the lowest price when it only depends on how one pays", () => {
    const card = ticket("Fare", 8.75, paidWith("Card"));
    const app = ticket("Fare", 8.75, paidWith("App"));
    const cash = ticket("Fare", 11, paidWith("Cash"));
    expect(extractFareSummary(trip({ legProducts: [[[cash, card, app]]] }))).toMatchObject({
      amount: 8.75,
      media: ["Card", "App"],
    });
  });

  it("shows the full price and lists the reduced ones", () => {
    const products = [
      ticket("Fare", 1, rider("Senior", false)),
      ticket("Fare", 0, rider("Youth", false)),
      ticket("Fare", 3, rider("Adult", true)),
    ];
    expect(
      extractFareSummary(trip({ rule: "A_AB", legProducts: [[products], [products]] })),
    ).toMatchObject({
      amount: 3,
      reduced: [
        { name: "Senior", amount: 1 },
        { name: "Youth", amount: 0 },
      ],
    });
  });

  it("follows the transfer rule", () => {
    const legProducts = [[[ticket("Bus", 2)]], [[ticket("Metro", 3)]]];
    const transferProducts = [ticket("Transfer", 0.5)];
    expect(amountOf({ rule: "A_AB", legProducts })).toBe(2);
    expect(amountOf({ rule: "A_AB", legProducts, transferProducts })).toBe(2.5);
    expect(amountOf({ rule: "A_AB_B", legProducts, transferProducts })).toBe(5.5);
    expect(amountOf({ rule: "AB", legProducts, transferProducts })).toBe(0.5);
  });

  it("uses the second-class price", () => {
    const first = ticket("Single", 4.8, { travelClass: "first" });
    const second = ticket("Single", 2.8, { travelClass: "second" });
    expect(amountOf({ legProducts: [[[second, first]]] })).toBe(2.8);
    expect(amountOf({ legProducts: [[[first]]] })).toBeUndefined();
  });

  it("tells no price for a trip with a ride of unknown price", () => {
    const known = { legProducts: [[[ticket("Metro", 2.55)]]] };
    expect(amountOf(known, { legProducts: [[[]]] })).toBeUndefined();
    const { fare, legs } = trip(known);
    expect(extractFareSummary({ fare, legs: [...legs, ride()] })).toBeNull();
    expect(extractFareSummary({ fare: undefined, legs })).toBeNull();
    expect(extractFareSummary({ fare: { transfers: [] }, legs: [walk] })).toBeNull();
  });

  it("tells no price when several could apply", () => {
    const card = paidWith("Card");
    const amountOfChoice = (...products: FareProduct[]) => amountOf({ legProducts: [[products]] });
    expect(amountOfChoice(ticket("Bus", 1.7), ticket("Subway", 2.4))).toBeUndefined();
    expect(amountOfChoice(ticket("Bus", 1.7, card), ticket("Subway", 2.4, card))).toBeUndefined();
    expect(amountOfChoice(ticket("Free", 0), ticket("Subway", 2.4, card))).toBeUndefined();
  });

  it("tells no price when one ticket may cover two rides", () => {
    const metro = { legProducts: [[[ticket("Metro/Train", 2.55)]]] };
    expect(amountOf(metro, metro)).toBeUndefined();
  });

  it("does not add prices in different currencies", () => {
    expect(
      amountOf(
        { legProducts: [[[ticket("Bus", 2)]]] },
        { legProducts: [[[ticket("Tram", 3, { currency: "CHF" })]]] },
      ),
    ).toBeUndefined();
  });
});

describe("formatFare", () => {
  it("writes the amount as the reader's language does", () => {
    expect(formatFare(4.6, "EUR", "en")).toBe("€4.60");
    expect(formatFare(4.6, "EUR", "de").replace(/\s/g, " ")).toBe("4,60 €");
  });
});
