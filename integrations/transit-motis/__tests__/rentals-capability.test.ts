import { fakeHttpClient, httpStatus } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { createTransitousInstance } from "../instances.js";
import {
  getRentalFormFactors,
  refreshRentalFormFactors,
  routableFormFactorsFromGroups,
} from "../rentals-capability.js";

describe("routableFormFactorsFromGroups", () => {
  it("unions routable form factors across groups in a stable order", () => {
    const groups = [
      { formFactors: ["BICYCLE", "CARGO_BICYCLE"] },
      { formFactors: ["SCOOTER_STANDING"] },
      { formFactors: ["BICYCLE"] },
    ];
    expect(routableFormFactorsFromGroups(groups as never)).toEqual([
      "BICYCLE",
      "CARGO_BICYCLE",
      "SCOOTER_STANDING",
    ]);
  });

  it("drops non-routable factors like OTHER", () => {
    const groups = [{ formFactors: ["BICYCLE", "OTHER"] }];
    expect(routableFormFactorsFromGroups(groups as never)).toEqual(["BICYCLE"]);
  });

  it("returns an empty list for no groups or empty factors", () => {
    expect(routableFormFactorsFromGroups(undefined)).toEqual([]);
    expect(routableFormFactorsFromGroups([{ formFactors: [] }] as never)).toEqual([]);
  });
});

it("shares discovery within a generation, keeps the last answer on failure and retries only on demand", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    let failing = false;
    const http = fakeHttpClient(() =>
      failing ? httpStatus(503) : { providerGroups: [{ formFactors: ["CAR"] }] },
    );
    const instance = createTransitousInstance({ http, transitousUrl: "https://hosted.example" });
    await refreshRentalFormFactors(instance);
    expect(getRentalFormFactors(instance)).toEqual(["CAR"]);
    expect(
      getRentalFormFactors(
        createTransitousInstance({ http, transitousUrl: "https://hosted.example" }),
      ),
    ).toEqual([]);
    await refreshRentalFormFactors(instance);
    expect(http.calls).toHaveLength(1);
    failing = true;
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await refreshRentalFormFactors(instance);
    expect(getRentalFormFactors(instance)).toEqual(["CAR"]);
    await refreshRentalFormFactors(instance);
    expect(http.calls).toHaveLength(2);
    vi.setSystemTime(Date.now() + 30_000);
    await refreshRentalFormFactors(instance);
    expect(http.calls).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});
