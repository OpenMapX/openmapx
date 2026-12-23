import { PbfWriter } from "pbf";
import { describe, expect, it } from "vitest";
import { decodeSwissGtfsRtFeedToObject } from "../index.js";

function writeTrip(trip: { tripId: string; originalTripId?: string }, pbf: PbfWriter): void {
  pbf.writeStringField(1, trip.tripId);
  pbf.writeStringField(3, "20250203");
  if (trip.originalTripId) pbf.writeStringField(8, trip.originalTripId);
}

function feedBytes(trips: Array<{ tripId: string; originalTripId?: string } | null>): Uint8Array {
  const feed = new PbfWriter();
  feed.writeMessage(1, (version, pbf) => pbf.writeStringField(1, version), "2.0");
  trips.forEach((trip, index) => {
    feed.writeMessage(
      2,
      (entity, pbf) => {
        pbf.writeStringField(1, `entity-${index}`);
        if (entity)
          pbf.writeMessage(3, (value, update) => update.writeMessage(1, writeTrip, value), entity);
      },
      trip,
    );
  });
  return feed.finish();
}

describe("Swiss GTFS-RT profile", () => {
  it("reads the journey each trip update belongs to alongside the standard fields", () => {
    const feed = decodeSwissGtfsRtFeedToObject(
      feedBytes([
        { tripId: "1.TA.1-1-A-j25-1.1.H", originalTripId: "ch:1:sjyid:100001:2179-001" },
        null,
        { tripId: "2.TA.1-1-A-j25-1.1.H" },
        { tripId: "3.TA.1-1-A-j25-1.1.H", originalTripId: "ch:1:sjyid:100001:2181-001" },
      ]),
    );

    expect(
      feed.entity.map((entity: { tripUpdate?: { trip: unknown } }) => entity.tripUpdate?.trip),
    ).toEqual([
      {
        tripId: "1.TA.1-1-A-j25-1.1.H",
        startDate: "20250203",
        originalTripId: "ch:1:sjyid:100001:2179-001",
      },
      undefined,
      { tripId: "2.TA.1-1-A-j25-1.1.H", startDate: "20250203" },
      {
        tripId: "3.TA.1-1-A-j25-1.1.H",
        startDate: "20250203",
        originalTripId: "ch:1:sjyid:100001:2181-001",
      },
    ]);
  });

  it("rejects a truncated feed", () => {
    const bytes = feedBytes([{ tripId: "1", originalTripId: "ch:1:sjyid:100001:2179-001" }]);
    expect(() => decodeSwissGtfsRtFeedToObject(bytes.subarray(0, bytes.length - 4))).toThrow();
  });
});
