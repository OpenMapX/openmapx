import { describe, expect, it } from "vitest";
import {
  motisScheduledJourney,
  motisTrainNumber,
  SAME_TRAIN_RADIUS_M,
  sameScheduledJourney,
  sameTrain,
  serviceJourneyRef,
  trainNumberOf,
} from "./scheduled-journey";
import type { LiveTransitVehicle } from "./types/transit";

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

describe("train numbers", () => {
  it.each([
    ["ICE 204", "204"],
    ["ICE 6", "6"],
    ["EC 151", "151"],
    ["EIC 40", "40"],
    ["NJ 0420", "420"],
    ["RB10 (25055)", "25055"],
    ["RE59 (15164)", "15164"],
    ["S1 (35123)", "35123"],
  ])("reads %j as train %j", (name, number) => {
    expect(trainNumberOf(name)).toBe(number);
  });

  it.each(["RE5", "S1", "RB 10", "Bus 61", "", "ICE", "(25055)", "IC6", "ICE204"])(
    "reads no train number from the line name %j",
    (name) => {
      expect(trainNumberOf(name)).toBeUndefined();
    },
  );

  it("reads a MOTIS train number only from the German DELFI feed", () => {
    expect(motisTrainNumber("20261211_05:16_de-DELFI_3509110349", "ICE 204")).toBe("204");
    expect(motisTrainNumber("20261211_08:02_de-DELFI_3509013811", "RB10 (25055)")).toBe("25055");
    // SBB's IC6 line and a Trenitalia EC from Transitous: not DELFI, not read.
    expect(
      motisTrainNumber("20261211_09:31_ch-opentransportdata_1.TA.91-6-A-j26-1.1.H", "IC 6"),
    ).toBeUndefined();
    expect(
      motisTrainNumber(
        "20261211_08:02_it-trenitalia_0083_60083_0_v_6-151-33CC-0083_v_6-151-33CC-0083",
        "EC 151",
      ),
    ).toBeUndefined();
  });

  const train = (partial: Partial<LiveTransitVehicle>): LiveTransitVehicle => ({
    id: "t",
    provider: "test",
    sourceId: "test",
    updatedAt: "2026-12-11T08:00:00Z",
    mode: "rail",
    displayLabel: "ICE 204",
    positionKind: "observed",
    trainNumber: "204",
    lat: 50,
    lng: 8,
    ...partial,
  });

  it("matches one number within the radius only", () => {
    // 0.25 degrees of latitude is about 27.8 km; 0.3 is about 33.4 km.
    expect(SAME_TRAIN_RADIUS_M).toBe(30_000);
    expect(sameTrain(train({}), train({ lat: 50.25 }))).toBe(true);
    expect(sameTrain(train({}), train({ lat: 50.3 }))).toBe(false);
    expect(sameTrain(train({}), train({ trainNumber: "205" }))).toBe(false);
    expect(sameTrain(train({}), train({ mode: "bus" }))).toBe(false);
    expect(sameTrain(train({ trainNumber: undefined }), train({ trainNumber: undefined }))).toBe(
      false,
    );
  });
});
