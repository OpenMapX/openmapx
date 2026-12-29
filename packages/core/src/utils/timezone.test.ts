import { describe, expect, it } from "vitest";
import { localDateInZone, timeZoneAt, tzOffsetMinutes, zonedWallClockToInstant } from "./timezone";

describe("timeZoneAt", () => {
  it.each([
    ["Ciudad Juárez", 31.6904, -106.4245, "America/Ciudad_Juarez", "2026-11-21T12:00:00Z", -420],
    ["Coyhaique", -45.5752, -72.0662, "America/Coyhaique", "2026-07-15T12:00:00Z", -180],
  ] as const)(
    "uses the current zone and offset for %s",
    (_city, lat, lng, expected, at, offset) => {
      const zone = timeZoneAt(lat, lng);
      expect(zone).toBe(expected);
      expect(tzOffsetMinutes(new Date(at), zone ?? "")).toBe(offset);
    },
  );

  it("resolves ordinary coordinates in latitude, longitude order", () => {
    expect(timeZoneAt(52, 13)).toBe("Europe/Berlin");
    expect(timeZoneAt(49, -123)).toBe("America/Vancouver");
  });

  it("keeps Nuuk's renamed zone equivalent to its legacy alias", () => {
    const zone = timeZoneAt(64.1835, -51.7216);
    expect(zone).toBe("America/Nuuk");
    const at = new Date("2026-01-15T12:00:00Z");
    expect(tzOffsetMinutes(at, zone ?? "")).toBe(tzOffsetMinutes(at, "America/Godthab"));
  });

  it.each([
    [Number.NaN, 13],
    [52, Number.NaN],
    [Number.POSITIVE_INFINITY, 13],
    [52, Number.NEGATIVE_INFINITY],
    [91, 13],
    [-91, 13],
    [52, 181],
    [52, -181],
  ])("returns null for invalid coordinates (%s, %s)", (lat, lng) => {
    expect(timeZoneAt(lat, lng)).toBeNull();
  });
});

describe("zonedWallClockToInstant", () => {
  it("resolves ordinary DST and non-DST wall clocks", () => {
    expect(zonedWallClockToInstant("Europe/Berlin", "2026-07-10T22:00")?.toISOString()).toBe(
      "2026-07-10T20:00:00.000Z",
    );
    expect(zonedWallClockToInstant("Asia/Kolkata", "2026-07-10T08:00")?.toISOString()).toBe(
      "2026-07-10T02:30:00.000Z",
    );
  });

  it("chooses the first valid instant after a spring-forward gap", () => {
    expect(zonedWallClockToInstant("Europe/Berlin", "2026-03-29T02:30")?.toISOString()).toBe(
      "2026-03-29T01:00:00.000Z",
    );
  });

  it("chooses the earlier instant for an ambiguous fall-back wall clock", () => {
    expect(zonedWallClockToInstant("Europe/Berlin", "2026-10-25T02:30")?.toISOString()).toBe(
      "2026-10-25T00:30:00.000Z",
    );
  });

  it("handles a DST transition that skips local midnight", () => {
    expect(zonedWallClockToInstant("America/Santiago", "2026-09-06T00:00")?.toISOString()).toBe(
      "2026-09-06T04:00:00.000Z",
    );
  });

  it("rejects invalid dates, wall clocks, and zones", () => {
    expect(zonedWallClockToInstant("Europe/Berlin", "2026-02-30T12:00")).toBeNull();
    expect(zonedWallClockToInstant("Europe/Berlin", "not-a-date")).toBeNull();
    expect(zonedWallClockToInstant("Mars/Olympus", "2026-01-01T00:00")).toBeNull();
    // Repeated invalid zone lookups must keep returning null (errors are never cached).
    expect(zonedWallClockToInstant("Mars/Olympus", "2026-01-01T00:00")).toBeNull();
  });

  it("handles half-hour and 45-minute zones including southern-hemisphere DST", () => {
    expect(zonedWallClockToInstant("Asia/Kolkata", "2026-01-15T00:15")?.toISOString()).toBe(
      "2026-01-14T18:45:00.000Z",
    );
    expect(zonedWallClockToInstant("Pacific/Chatham", "2026-07-15T12:00")?.toISOString()).toBe(
      "2026-07-14T23:15:00.000Z",
    );
    // Pacific/Chatham springs forward from 02:45 (+12:45) to 03:45 (+13:45) on 2026-09-27.
    expect(zonedWallClockToInstant("Pacific/Chatham", "2026-09-27T03:00")?.toISOString()).toBe(
      "2026-09-26T14:00:00.000Z",
    );
    // Pacific/Chatham falls back from 03:45 (+13:45) to 02:45 (+12:45) on 2026-04-05.
    expect(zonedWallClockToInstant("Pacific/Chatham", "2026-04-05T03:00")?.toISOString()).toBe(
      "2026-04-04T13:15:00.000Z",
    );
  });

  it("reuses the cached constant day offset and invalidates when Intl.DateTimeFormat is replaced", () => {
    const RealDateTimeFormat = Intl.DateTimeFormat;
    let formatToPartsCalls = 0;
    const countingStub = new Proxy(RealDateTimeFormat, {
      construct(target, args) {
        const instance = Reflect.construct(target, args) as Intl.DateTimeFormat;
        return new Proxy(instance, {
          get(inner, prop, receiver) {
            if (prop === "formatToParts") {
              return (date?: Date | number) => {
                formatToPartsCalls++;
                return instance.formatToParts(date);
              };
            }
            return Reflect.get(inner, prop, receiver);
          },
        });
      },
    });

    Intl.DateTimeFormat = countingStub;
    try {
      expect(zonedWallClockToInstant("Europe/Berlin", "2026-07-14T08:00")?.toISOString()).toBe(
        "2026-07-14T06:00:00.000Z",
      );
      const callsAfterWarmup = formatToPartsCalls;
      expect(callsAfterWarmup).toBeGreaterThan(0);

      // Subsequent wall clocks and localDateInZone on the same UTC day hit the cache.
      expect(zonedWallClockToInstant("Europe/Berlin", "2026-07-14T22:30")?.toISOString()).toBe(
        "2026-07-14T20:30:00.000Z",
      );
      expect(localDateInZone(new Date("2026-07-14T23:00:00Z"), "Europe/Berlin")).toBe("2026-07-15");
      expect(formatToPartsCalls).toBe(callsAfterWarmup);
    } finally {
      Intl.DateTimeFormat = RealDateTimeFormat;
    }

    // Switching back to the real constructor invalidates entries created under the stub.
    expect(zonedWallClockToInstant("Europe/Berlin", "2026-07-14T08:00")?.toISOString()).toBe(
      "2026-07-14T06:00:00.000Z",
    );
  });
});

describe("localDateInZone", () => {
  it("returns the local calendar date", () => {
    expect(localDateInZone(new Date("2026-06-30T23:00:00Z"), "Europe/Berlin")).toBe("2026-07-01");
    expect(localDateInZone(new Date("2026-07-02T02:00:00Z"), "America/Vancouver")).toBe(
      "2026-07-01",
    );
    expect(localDateInZone(new Date("2026-07-14T12:00:00Z"), "Pacific/Chatham")).toBe("2026-07-15");
    expect(localDateInZone(new Date("2026-03-29T00:30:00Z"), "Europe/Berlin")).toBe("2026-03-29");
    expect(localDateInZone(new Date("2026-09-06T03:30:00Z"), "America/Santiago")).toBe(
      "2026-09-05",
    );
    expect(localDateInZone(new Date("2026-09-06T04:00:00Z"), "America/Santiago")).toBe(
      "2026-09-06",
    );
  });

  it.each(["unsupported", "unrecognized"])("uses calendar parts when shortOffset is %s", (mode) => {
    const original = Intl.DateTimeFormat;
    Intl.DateTimeFormat = new Proxy(original, {
      construct(target, args) {
        if (args[1]?.timeZoneName !== "shortOffset") return Reflect.construct(target, args);
        if (mode === "unsupported") throw new RangeError("shortOffset unavailable");
        return { formatToParts: () => [{ type: "timeZoneName", value: "UTC+1" }] };
      },
    });
    try {
      const at = new Date("2026-03-29T23:30:00Z");
      expect(localDateInZone(at, "Europe/London")).toBe("2026-03-30");
      expect(() => localDateInZone(at, "Mars/Olympus")).toThrow(RangeError);
    } finally {
      Intl.DateTimeFormat = original;
    }
  });

  it("throws RangeError for an invalid date or unknown timezone", () => {
    expect(() => localDateInZone(new Date(Number.NaN), "Europe/Berlin")).toThrow(RangeError);
    expect(() => localDateInZone(new Date("2026-07-10T12:00:00Z"), "Mars/Olympus")).toThrow(
      RangeError,
    );
  });
});
