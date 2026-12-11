import { describe, expect, it } from "vitest";
import {
  motisScheduledJourney,
  sameScheduledJourney,
  serviceJourneyRef,
} from "./scheduled-journey";

describe("scheduled journey references", () => {
  it("reads the ServiceJourney from a MOTIS trip id whatever the feed tag", () => {
    expect(
      motisScheduledJourney("20261210_22:40_no-Entur_VYG:ServiceJourney:2273_764892-R"),
    ).toEqual({ id: "VYG:ServiceJourney:2273_764892-R", operatingDay: "2026-12-10" });
    expect(
      motisScheduledJourney("20261210_22:42_no_entur_x_FLT:ServiceJourney:1-2614-3813-20261210"),
    ).toEqual({ id: "FLT:ServiceJourney:1-2614-3813-20261210", operatingDay: "2026-12-10" });
  });

  it("names no journey for GTFS trip ids of another shape", () => {
    expect(motisScheduledJourney("20261106_20:22_de-DELFI_3468557554")).toBeUndefined();
    expect(motisScheduledJourney("20261210_18:19_se-Trafiklab_740645021140000001")).toBeUndefined();
    expect(motisScheduledJourney("not-a-motis-id")).toBeUndefined();
    expect(serviceJourneyRef("3468557554")).toBeUndefined();
  });

  it("keeps an operating day only in calendar form", () => {
    expect(serviceJourneyRef("RUT:ServiceJourney:1", "2026-12-10")).toEqual({
      id: "RUT:ServiceJourney:1",
      operatingDay: "2026-12-10",
    });
    expect(serviceJourneyRef("RUT:ServiceJourney:1", "10.12.2026")).toEqual({
      id: "RUT:ServiceJourney:1",
    });
  });

  it("treats runs up to a day apart as the same run", () => {
    const ref = { id: "RUT:ServiceJourney:1", operatingDay: "2026-12-10" };
    expect(sameScheduledJourney(ref, { ...ref, operatingDay: "2026-12-09" })).toBe(true);
    expect(sameScheduledJourney(ref, { ...ref, operatingDay: "2026-12-12" })).toBe(false);
    expect(sameScheduledJourney(ref, { id: ref.id })).toBe(true);
    expect(sameScheduledJourney(ref, { id: "RUT:ServiceJourney:2" })).toBe(false);
  });
});
