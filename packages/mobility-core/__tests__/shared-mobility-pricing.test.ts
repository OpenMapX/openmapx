import { describe, expect, it } from "vitest";
import { planRates, pricingSummary } from "../src/shared-mobility-pricing.js";

const plan = (name: string, rates: object, currency = "EUR") => ({ name, currency, ...rates });

describe("planRates", () => {
  it("reads rates per kilometre and per hour whatever interval they are charged in", () => {
    expect(
      planRates({
        price: 1,
        perKmPricing: [{ rate: 2, interval: 5 }],
        perMinPricing: [{ rate: 1.5, interval: 30 }],
      }),
    ).toEqual({ flatRate: 1, perKmRate: 0.4, perHourRate: 3 });
  });

  it("adds what is charged once to the flat price", () => {
    const perMinPricing = [{ rate: 2, interval: 0 }];
    expect(planRates({ price: 0, perMinPricing })).toEqual({ flatRate: 2 });
    expect(
      planRates({ price: 1, perKmPricing: [{ rate: 0.5, interval: 0 }], perMinPricing }),
    ).toEqual({ flatRate: 3.5 });
  });

  it("has no rate for what is free", () => {
    expect(planRates({ price: 0, perKmPricing: [{ rate: 0, interval: 1 }] })).toEqual({});
    expect(planRates({ price: null, perKmPricing: null, perMinPricing: [] })).toEqual({});
  });
});

describe("pricingSummary", () => {
  const payPerRide = plan("Pay per ride", { flatRate: 1, perHourRate: 15 });
  const unlockFree = plan("Subscriber", { flatRate: 9.9, perHourRate: 3 });
  const dayPass = plan("Day pass", { flatRate: 12 });

  it("shows one plan, never the lowest rates of several", () => {
    expect(pricingSummary([unlockFree, dayPass, payPerRide])).toBe("1.00 € + 15.00 €/h");
  });

  it("takes the plan that makes a short ride cheapest", () => {
    const perKilometre = plan("By distance", { perKmRate: 0.5 }, "CHF");
    expect(pricingSummary([payPerRide, perKilometre])).toBe("0.50 CHF/km");
  });

  it("says nothing without a price", () => {
    expect(pricingSummary([])).toBeUndefined();
    expect(pricingSummary([plan("Free", {})])).toBeUndefined();
  });
});
