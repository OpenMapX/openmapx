import { createMockIntegrationContext, nth } from "@openmapx/integration-framework/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISCOVERY,
  FEED_DOCUMENTS,
  LEAN_FEED_CONFIG,
  LEAN_FEED_DOCUMENTS,
  LEAN_IN_ZONE,
  REALTIME_BOOKING,
  SERVICE_TIME,
  SYSTEM_INFORMATION,
} from "./__fixtures__/feed.js";
import { createGofsRideProvider } from "./provider.js";

beforeEach(() => {
  vi.setSystemTime(new Date(SERVICE_TIME));
  return () => {
    vi.useRealTimers();
  };
});

const feedConfig = { id: "example", name: "Example Taxi", url: "https://feed.example/gofs.json" };
const inZone = [-73.57, 45.5] as [number, number];
const outOfZone = [2.35, 48.85] as [number, number];

function providerWith(extra: Record<string, unknown> = {}) {
  const docs: Record<string, unknown> = { ...FEED_DOCUMENTS, ...extra };
  const ctx = createMockIntegrationContext({ id: "ride-gofs", config: {} });
  const fetchJson = vi.fn(async (url: string) => {
    const base = url.replace(/\?.*/, "");
    if (base === "https://feed.example/realtime_booking") return REALTIME_BOOKING;
    if (base === "https://feed.example/wait_time") {
      return { data: { wait_times: [{ brand_id: "large", wait_time: 600 }] } };
    }
    if (!(base in docs)) throw new Error(`404 ${base}`);
    return docs[base];
  });
  return { provider: createGofsRideProvider(ctx, feedConfig, fetchJson), fetchJson };
}

describe("getAvailability", () => {
  it("is available inside the service zone, with the matching brands", async () => {
    const { provider } = providerWith();
    const result = await provider.getAvailability({ pickup: inZone, dropoff: inZone });
    expect(result.data.available).toBe(true);
    expect(result.data.coverageChecked).toBe(true);
    expect(result.data.products.map((p) => p.id)).toEqual(["regular", "large"]);
    expect(nth(result.data.products, 0).name).toBe("Regular Ride");
    expect(nth(result.data.products, 0).color).toBe("#0055AA");
  });

  it("is unavailable outside every zone", async () => {
    const { provider } = providerWith();
    const result = await provider.getAvailability({ pickup: outOfZone });
    expect(result.data.available).toBe(false);
    expect(result.data.reason).toBe("outside-service-area");
  });

  it("surfaces the feed's booking rules", async () => {
    const { provider } = providerWith();
    const result = await provider.getAvailability({ pickup: inZone });
    expect(result.data.bookingRules?.bookingType).toBe(0);
    expect(result.data.bookingRules?.infoUrl).toBe("https://feed.example/how-to-book");
  });

  it("applies a rule with no brand_id to every service brand", async () => {
    // The spec: "If this field is not provided, the operating rule applies to
    // every service brand defined in service_brands.json." Skipping such a
    // rule would report no products and drop a feed that does cover the trip.
    const { provider } = providerWith({
      "https://feed.example/operating_rules.json": {
        ttl: 3600,
        data: {
          operating_rules: [
            { from_zone_id: "city", to_zone_id: "city", calendars: ["all"], fare_id: "std" },
          ],
        },
      },
    });
    const result = await provider.getAvailability({ pickup: inZone, dropoff: inZone });
    expect(result.data.available).toBe(true);
    expect(result.data.products.map((p) => p.id)).toEqual(["regular", "large"]);
  });

  it("attributes to the feed's system name", async () => {
    const { provider } = providerWith();
    const result = await provider.getAvailability({ pickup: inZone });
    expect(nth(result.attributions, 0).name).toBe("Example Taxi Registry");
  });
});

describe("getQuotes", () => {
  it("prefers realtime_booking, marking the fare as quoted", async () => {
    const { provider } = providerWith();
    const result = await provider.getQuotes?.({ pickup: inZone, dropoff: inZone });
    const quote = result?.data.find((q) => q.productId === "regular");
    expect(quote?.pickupEtaSeconds).toBe(240);
    expect(quote?.travelSeconds).toBe(900);
    expect(quote?.fare).toEqual({ amount: 18.75, currency: "CAD", basis: "quoted" });
    expect(quote?.handoff?.webUrl).toContain("https://feed.example/book");
    expect(quote?.handoff?.androidUrl).toBe("exampletaxi://book");
    expect(quote?.handoff?.carriesCoordinates).toBe(true);
  });

  it("preserves the scheduled instant in realtime booking handoffs after a DST change", async () => {
    const { provider } = providerWith();
    const result = await provider.getQuotes?.({
      pickup: inZone,
      dropoff: inZone,
      pickupAt: "2026-11-01T03:30",
    });
    const handoff = result?.data.find((quote) => quote.productId === "regular")?.handoff;
    expect(handoff).toBeDefined();
    const url = new URL(handoff?.webUrl ?? "");
    expect(url.searchParams.get("pickup_time")).toBe(
      String(Date.parse("2026-11-01T08:30:00Z") / 1000),
    );
    expect(url.searchParams.get("pickup_lat")).toBe("45.5");
    expect(handoff?.androidUrl).toBe("exampletaxi://book");
  });

  it("falls back to wait_time plus the static tariff, marking the fare estimated", async () => {
    const { provider } = providerWith();
    const result = await provider.getQuotes?.({
      pickup: inZone,
      dropoff: inZone,
      route: { distanceMeters: 8000, durationSeconds: 900 },
    });
    const quote = result?.data.find((q) => q.productId === "large");
    // 3.50 rider + (8 km x 1.75) + (15 min x 0.65) = 3.50 + 14 + 9.75
    expect(quote?.pickupEtaSeconds).toBe(600);
    expect(quote?.fare?.basis).toBe("estimated");
    expect(quote?.fare?.amount).toBeCloseTo(27.25, 2);
  });

  it("omits the fare when there is no route to price against", async () => {
    const { provider } = providerWith();
    const result = await provider.getQuotes?.({ pickup: inZone, dropoff: inZone });
    const quote = result?.data.find((q) => q.productId === "large");
    expect(quote?.pickupEtaSeconds).toBe(600);
    expect(quote?.fare).toBeUndefined();
  });

  it("returns nothing outside the service area", async () => {
    const { provider } = providerWith();
    const result = await provider.getQuotes?.({ pickup: outOfZone });
    expect(result?.data).toEqual([]);
  });
});

describe("createHandoff", () => {
  it("uses the feed's booking_url with GOFS deep-link parameters", async () => {
    const { provider } = providerWith();
    const handoff = await provider.createHandoff({ pickup: inZone, dropoff: [-73.6, 45.52] });
    const url = new URL(handoff.webUrl);
    expect(url.origin + url.pathname).toBe("https://feed.example/book");
    expect(url.searchParams.get("pickup_lat")).toBe("45.5");
    expect(url.searchParams.get("drop_off_lon")).toBe("-73.6");
    expect(handoff.carriesCoordinates).toBe(true);
    expect(handoff.phoneNumber).toBe("+15550001111");
  });

  it("converts a wall-clock pickup time to GOFS epoch seconds in the feed's timezone", async () => {
    const { provider } = providerWith();
    // The fixture's system timezone is America/Toronto (UTC-4 in August), so
    // 14:00 local is 18:00 UTC.
    const handoff = await provider.createHandoff({
      pickup: inZone,
      dropoff: inZone,
      pickupAt: "2026-08-11T14:00",
    });
    const pickupTime = new URL(handoff.webUrl).searchParams.get("pickup_time");
    expect(pickupTime).toBe(String(Date.parse("2026-08-11T18:00:00Z") / 1000));
  });

  it.each([
    ["after the spring transition", "America/Toronto", "2026-03-08T03:30", "2026-03-08T07:30:00Z"],
    ["after the fall transition", "America/Toronto", "2026-11-01T03:30", "2026-11-01T08:30:00Z"],
    [
      "the earlier instant in a fold",
      "America/Toronto",
      "2026-11-01T01:30",
      "2026-11-01T05:30:00Z",
    ],
    [
      "the first valid instant after a gap",
      "America/Toronto",
      "2026-03-08T02:30",
      "2026-03-08T07:00:00Z",
    ],
    ["a fractional-hour offset", "Asia/Kolkata", "2026-08-11T14:00", "2026-08-11T08:30:00Z"],
    ["midnight", "America/Toronto", "2026-08-11T00:00", "2026-08-11T04:00:00Z"],
  ])("uses feed-local Unix seconds for %s", async (_label, timezone, pickupAt, expected) => {
    const { provider } = providerWith({
      "https://feed.example/system_information.json": {
        ...SYSTEM_INFORMATION,
        data: { ...SYSTEM_INFORMATION.data, timezone },
      },
    });
    const handoff = await provider.createHandoff({ pickup: inZone, dropoff: inZone, pickupAt });
    expect(new URL(handoff.webUrl).searchParams.get("pickup_time")).toBe(
      String(Date.parse(expected) / 1000),
    );
  });

  it.each([
    ["malformed input", "America/Toronto", "not-a-date"],
    ["an impossible calendar date", "America/Toronto", "2026-02-30T14:00"],
    ["an invalid hour", "America/Toronto", "2026-08-11T25:00"],
    ["an unknown timezone", "Unknown/Zone", "2026-08-11T14:00"],
    ["an empty pickup time", "America/Toronto", ""],
  ])(
    "omits unresolvable pickup_time for %s while preserving the handoff",
    async (_label, timezone, pickupAt) => {
      const { provider } = providerWith({
        "https://feed.example/system_information.json": {
          ...SYSTEM_INFORMATION,
          data: { ...SYSTEM_INFORMATION.data, timezone },
        },
      });
      const handoff = await provider.createHandoff({
        pickup: inZone,
        dropoff: [-73.6, 45.52],
        pickupAddress: "Pickup address",
        dropoffAddress: "Dropoff address",
        pickupAt,
      });
      const url = new URL(handoff.webUrl);
      expect(url.origin + url.pathname).toBe("https://feed.example/book");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        pickup_lat: "45.5",
        pickup_lon: "-73.57",
        pickup_address: "Pickup address",
        drop_off_lat: "45.52",
        drop_off_lon: "-73.6",
        drop_off_address: "Dropoff address",
      });
      expect(handoff.phoneNumber).toBe("+15550001111");
      expect(handoff.carriesCoordinates).toBe(true);
    },
  );

  it("omits pickup_time when the ride is immediate", async () => {
    const { provider } = providerWith();
    const handoff = await provider.createHandoff({ pickup: inZone, dropoff: inZone });
    expect(new URL(handoff.webUrl).searchParams.has("pickup_time")).toBe(false);
  });

  it("falls back to the system URL when the feed publishes no booking url", async () => {
    const { provider } = providerWith({
      "https://feed.example/booking_rules.json": {
        ttl: 3600,
        data: { booking_rules: [{ from_zone_ids: ["city"], booking_type: 0 }] },
      },
    });
    const handoff = await provider.createHandoff({ pickup: inZone });
    expect(handoff.webUrl).toBe("https://feed.example/");
    expect(handoff.carriesCoordinates).toBe(false);
  });
});

describe("booking rules are matched to both trip endpoints", () => {
  const cityDropoff = [-73.6, 45.52] as [number, number];
  const airportDropoff = [-72.7, 45.5] as [number, number];
  // Inside the downtown zone, which overlaps the city zone.
  const downtownDropoff = [-73.9, 45.1] as [number, number];
  const pickupAt = "2026-08-14T14:00";

  const square = (west: number, south: number, east: number, north: number) => [
    [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ],
  ];
  const zone = (zoneId: string, coordinates: number[][][]) => ({
    type: "Feature",
    zone_id: zoneId,
    properties: { name: zoneId },
    geometry: { type: "Polygon", coordinates },
  });
  const operatingRule = (toZoneId: string) => ({
    from_zone_id: "city",
    to_zone_id: toZoneId,
    calendars: ["all"],
    brand_id: "regular",
    fare_id: "std",
  });

  const RULES = {
    airport: {
      from_zone_ids: ["city"],
      to_zone_ids: ["airport"],
      booking_type: 1,
      prior_notice_duration_min: 180,
      info_url: "https://feed.example/airport-info",
      booking_url: "https://feed.example/airport-booking",
      phone_number: "+15550002222",
    },
    city: {
      from_zone_ids: ["city"],
      to_zone_ids: ["city"],
      booking_type: 0,
      info_url: "https://feed.example/city-info",
      booking_url: "https://feed.example/city-booking",
      phone_number: "+15550003333",
    },
    downtown: {
      from_zone_ids: ["city"],
      to_zone_ids: ["downtown"],
      booking_type: 0,
      info_url: "https://feed.example/downtown-info",
      booking_url: "https://feed.example/downtown-booking",
      phone_number: "+15550004444",
    },
    omitted: {
      from_zone_ids: ["city"],
      booking_type: 0,
      info_url: "https://feed.example/omitted-info",
      booking_url: "https://feed.example/omitted-booking",
      phone_number: "+15550005555",
    },
    nulled: {
      from_zone_ids: ["city"],
      to_zone_ids: null,
      booking_type: 0,
      info_url: "https://feed.example/null-info",
      booking_url: "https://feed.example/null-booking",
      phone_number: "+15550006666",
    },
    empty: {
      from_zone_ids: ["city"],
      to_zone_ids: [],
      booking_type: 2,
      info_url: "https://feed.example/empty-info",
      booking_url: "https://feed.example/empty-booking",
      phone_number: "+15550007777",
    },
    wrongOrigin: {
      from_zone_ids: ["airport"],
      booking_type: 2,
      info_url: "https://feed.example/wrong-origin-info",
      booking_url: "https://feed.example/wrong-origin-booking",
      phone_number: "+15550008888",
    },
  } as const;
  type RuleName = keyof typeof RULES;

  function bookingProvider(ruleNames: RuleName[]) {
    return providerWith({
      "https://feed.example/zones.json": {
        ttl: 3600,
        data: {
          zones: {
            type: "FeatureCollection",
            features: [
              zone("city", square(-74, 45, -73, 46)),
              zone("downtown", square(-73.95, 45.05, -73.85, 45.15)),
              zone("airport", square(-72.9, 45, -72.5, 46)),
            ],
          },
        },
      },
      "https://feed.example/operating_rules.json": {
        ttl: 3600,
        data: {
          operating_rules: [operatingRule("city"), operatingRule("airport")],
        },
      },
      "https://feed.example/booking_rules.json": {
        ttl: 3600,
        data: { booking_rules: ruleNames.map((name) => RULES[name]) },
      },
    }).provider;
  }

  type Case = {
    name: string;
    rules: RuleName[];
    dropoff?: [number, number];
    // The rule that must be selected, or null when no rule applies.
    expected: RuleName | null;
  };
  const cases: Case[] = [
    {
      name: "picks the city rule for a city destination listed after an airport rule",
      rules: ["airport", "city"],
      dropoff: cityDropoff,
      expected: "city",
    },
    {
      name: "picks the airport rule for an airport destination",
      rules: ["airport", "city"],
      dropoff: airportDropoff,
      expected: "airport",
    },
    {
      name: "keeps origin-only first-match selection when no destination is supplied",
      rules: ["airport", "city"],
      expected: "airport",
    },
    {
      name: "treats a rule with no to_zone_ids as unrestricted",
      rules: ["omitted"],
      dropoff: airportDropoff,
      expected: "omitted",
    },
    {
      name: "treats a null to_zone_ids as unrestricted",
      rules: ["nulled"],
      dropoff: airportDropoff,
      expected: "nulled",
    },
    {
      name: "keeps feed order when an unrestricted rule precedes a specific one",
      rules: ["omitted", "city"],
      dropoff: cityDropoff,
      expected: "omitted",
    },
    {
      name: "matches no known destination with an empty to_zone_ids",
      rules: ["empty", "city"],
      dropoff: cityDropoff,
      expected: "city",
    },
    {
      name: "selects no rule when an empty to_zone_ids is the only candidate",
      rules: ["empty"],
      dropoff: cityDropoff,
      expected: null,
    },
    {
      name: "keeps an empty to_zone_ids rule selectable when no destination is supplied",
      rules: ["empty"],
      expected: "empty",
    },
    {
      name: "selects no rule when the destination zones do not intersect",
      rules: ["airport"],
      dropoff: cityDropoff,
      expected: null,
    },
    {
      name: "skips a rule that starts in another zone",
      rules: ["wrongOrigin", "city"],
      dropoff: cityDropoff,
      expected: "city",
    },
    {
      name: "matches when any of several overlapping destination zones fits",
      rules: ["downtown"],
      dropoff: downtownDropoff,
      expected: "downtown",
    },
  ];

  it.each(cases)("availability $name", async ({ rules, dropoff, expected }) => {
    const result = await bookingProvider(rules).getAvailability({
      pickup: inZone,
      dropoff,
      pickupAt,
    });
    expect(result.data.available).toBe(true);
    if (expected === null) {
      expect(result.data.bookingRules).toBeUndefined();
      return;
    }
    const rule = RULES[expected];
    expect(result.data.bookingRules?.bookingType).toBe(rule.booking_type);
    expect(result.data.bookingRules?.infoUrl).toBe(rule.info_url);
    expect(result.data.bookingRules?.priorNoticeMinutesMin).toBe(
      "prior_notice_duration_min" in rule ? rule.prior_notice_duration_min : undefined,
    );
  });

  it.each(cases)("handoff $name", async ({ rules, dropoff, expected }) => {
    const handoff = await bookingProvider(rules).createHandoff({
      pickup: inZone,
      dropoff,
      pickupAt,
    });
    if (expected === null) {
      expect(handoff.webUrl).toBe("https://feed.example/");
      expect(handoff.phoneNumber).toBe("+15550001111");
      expect(handoff.carriesCoordinates).toBe(false);
      return;
    }
    const rule = RULES[expected];
    const url = new URL(handoff.webUrl);
    expect(url.origin + url.pathname).toBe(rule.booking_url);
    expect(url.searchParams.get("pickup_lat")).toBe("45.5");
    expect(url.searchParams.has("pickup_time")).toBe(true);
    expect(handoff.phoneNumber).toBe(rule.phone_number);
    expect(handoff.carriesCoordinates).toBe(true);
  });
});

describe("contract shape", () => {
  it("declares quote capability and permits comparison", () => {
    const { provider } = providerWith();
    expect(provider.id).toBe("gofs-example");
    expect(provider.capabilities).toEqual({
      deepLink: true,
      quote: true,
      booking: false,
      tracking: false,
    });
    expect(provider.permitsComparison).toBe(true);
  });
});

/**
 * The lean feed is the realistic baseline: no fares, no booking rules, no
 * realtime booking, a language container, YYYYMMDD dates, HH:MM:SS windows,
 * unprefixed colours and zone-scoped wait times. If the provider only works
 * against the spec-shaped fixture it does not work against the one feed that
 * is actually live.
 */
describe("against the live Freebee feed shape", () => {
  function leanProvider() {
    const ctx = createMockIntegrationContext({ id: "ride-gofs", config: {} });
    const fetchJson = vi.fn(async (url: string) => {
      const base = url.replace(/\?.*/, "");
      const doc = LEAN_FEED_DOCUMENTS[base];
      if (!doc) throw new Error(`404 ${base}`);
      return doc;
    });
    return createGofsRideProvider(ctx, LEAN_FEED_CONFIG, fetchJson);
  }

  it("reads the service brand through the language container", async () => {
    const result = await leanProvider().getAvailability({
      pickup: LEAN_IN_ZONE,
      dropoff: LEAN_IN_ZONE,
      pickupAt: "2026-08-11T09:00",
    });
    expect(result.data.available).toBe(true);
    expect(result.data.products.map((p) => p.id)).toEqual(["shared_ride"]);
  });

  it("normalises the unprefixed brand colours into CSS colours", async () => {
    const result = await leanProvider().getAvailability({
      pickup: LEAN_IN_ZONE,
      pickupAt: "2026-08-11T09:00",
    });
    expect(nth(result.data.products, 0).color).toBe("#042553");
    expect(nth(result.data.products, 0).textColor).toBe("#FFFFFF");
  });

  it("takes seats and accessibility from the rule's vehicle types", async () => {
    const result = await leanProvider().getAvailability({
      pickup: LEAN_IN_ZONE,
      pickupAt: "2026-08-11T09:00",
    });
    expect(nth(result.data.products, 0).seats).toBe(6);
    expect(nth(result.data.products, 0).wheelchairAccessible).toBe(false);
  });

  it("is unavailable outside the HH:MM:SS pickup window", async () => {
    const result = await leanProvider().getAvailability({
      pickup: LEAN_IN_ZONE,
      pickupAt: "2026-08-11T23:00",
    });
    expect(result.data.available).toBe(false);
  });

  it("is unavailable on a day the YYYYMMDD calendar excludes", async () => {
    // 2026-08-09 is a Sunday; the calendar covers weekdays only.
    const result = await leanProvider().getAvailability({
      pickup: LEAN_IN_ZONE,
      pickupAt: "2026-08-09T09:00",
    });
    expect(result.data.available).toBe(false);
  });

  it("quotes a wait time from the zone-scoped entry, with no fare", async () => {
    const result = await leanProvider().getQuotes?.({
      pickup: LEAN_IN_ZONE,
      dropoff: LEAN_IN_ZONE,
      pickupAt: "2026-08-11T09:00",
      route: { distanceMeters: 5000, durationSeconds: 600 },
    });
    expect(result?.data).toHaveLength(1);
    const estimate = nth(result?.data ?? [], 0);
    expect(estimate.pickupEtaSeconds).toBe(300);
    // The feed publishes no fares, so there is nothing to price against.
    expect(estimate.fare).toBeUndefined();
  });

  it("falls back to the system URL for a feed with no booking rules", async () => {
    const handoff = await leanProvider().createHandoff({ pickup: LEAN_IN_ZONE });
    expect(handoff.webUrl).toBe("https://lean.example");
    expect(handoff.carriesCoordinates).toBe(false);
  });
});

/**
 * One provider serves many requests over its lifetime, so the static feed must
 * be re-consulted per operation (through the shared document cache and its
 * TTL policy) while a single operation (a quote resolves availability,
 * realtime booking and wait times) still works from one coherent snapshot.
 */
describe("static feed lifetime across provider operations", () => {
  const STATIC_URLS = {
    gofs: "https://feed.example/gofs.json",
    system_information: "https://feed.example/system_information.json",
    service_brands: "https://feed.example/service_brands.json",
    zones: "https://feed.example/zones.json",
    operating_rules: "https://feed.example/operating_rules.json",
    calendars: "https://feed.example/calendars.json",
    fares: "https://feed.example/fares.json",
    booking_rules: "https://feed.example/booking_rules.json",
  } as const;
  type StaticFile = keyof typeof STATIC_URLS;
  const REALTIME_URL = "https://feed.example/realtime_booking";
  const WAIT_URL = "https://feed.example/wait_time";
  const WAIT_URL_V2 = "https://feed.example/wait_time_v2";
  const STATIC_FILE_COUNT = Object.keys(STATIC_URLS).length;
  const pickupAt = "2026-08-11T14:00";
  const quoteRequest = {
    pickup: inZone,
    dropoff: inZone,
    pickupAt,
    route: { distanceMeters: 8000, durationSeconds: 900 },
  };

  const tariff = (kilometer: number) => ({
    fares: [
      {
        fare_id: "std",
        currency: "CAD",
        rider: [{ amount: 3.5 }],
        kilometer: [{ amount: kilometer }],
        minute: [{ amount: 0.65 }],
      },
    ],
  });

  /**
   * A controllable synthetic upstream. Documents are served as deep clones so
   * editing them later cannot reach a snapshot the provider already holds.
   */
  function syntheticSource(ttl: number) {
    const documents = new Map<string, Record<string, unknown>>();
    for (const [url, doc] of Object.entries(FEED_DOCUMENTS)) {
      documents.set(url, { ...(structuredClone(doc) as Record<string, unknown>), ttl });
    }
    const fetched: string[] = [];
    const failing = new Set<string>();
    const waits: Record<string, number> = { [WAIT_URL]: 600, [WAIT_URL_V2]: 300 };
    const source = {
      /** Called when a realtime_booking request arrives, after static loading. */
      onRealtime: undefined as (() => void | Promise<void>) | undefined,
      failing,
      waits,
      fetchJson: vi.fn(async (url: string) => {
        const base = url.replace(/\?.*/, "");
        fetched.push(base);
        if (base === REALTIME_URL) {
          const hook = source.onRealtime;
          if (hook) await hook();
          return structuredClone(REALTIME_BOOKING);
        }
        if (base in waits) {
          return { data: { wait_times: [{ brand_id: "large", wait_time: waits[base] }] } };
        }
        if (failing.has(base)) throw new Error(`503 ${base}`);
        const doc = documents.get(base);
        if (!doc) throw new Error(`404 ${base}`);
        return structuredClone(doc);
      }),
      setData(file: StaticFile, data: Record<string, unknown>) {
        const url = STATIC_URLS[file];
        documents.set(url, { ...documents.get(url), data });
      },
      setTtl(file: StaticFile, value: number) {
        const url = STATIC_URLS[file];
        documents.set(url, { ...documents.get(url), ttl: value });
      },
      setWaitEndpoint(url: string) {
        const discovery = structuredClone(DISCOVERY);
        for (const feed of discovery.data.en.feeds) if (feed.name === "wait_time") feed.url = url;
        documents.set(STATIC_URLS.gofs, { ...discovery, ttl });
      },
      /** Upstream requests since the last call, query strings removed. */
      takeFetches() {
        return fetched.splice(0);
      },
    };
    return source;
  }

  /** Counts fetches per base URL. */
  const countOf = (fetches: string[], url: string) => fetches.filter((u) => u === url).length;

  /** A shared cache that honours entry lifetimes against an explicit clock. */
  function ttlCache(clock: { now: number }) {
    const store = new Map<string, { value: unknown; expiresAt: number }>();
    return {
      get: async (key: string) => {
        const entry = store.get(key);
        return (entry && entry.expiresAt > clock.now ? entry.value : null) as never;
      },
      set: async (key: string, value: unknown, ttlSeconds?: number) => {
        store.set(key, { value, expiresAt: clock.now + (ttlSeconds ?? 0) * 1000 });
      },
      del: async (key: string) => void store.delete(key),
      withCache: async <T>(_key: string, _ttl: number, fn: (signal: AbortSignal) => Promise<T>) =>
        fn(new AbortController().signal),
    };
  }

  function providerOver(
    source: ReturnType<typeof syntheticSource>,
    cache?: ReturnType<typeof ttlCache>,
  ) {
    const ctx = createMockIntegrationContext({ id: "ride-gofs", config: {}, cache });
    return createGofsRideProvider(ctx, feedConfig, source.fetchJson);
  }

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  describe("a ttl-0 feed is refreshed by each operation", () => {
    it("getAvailability sees operating rules that were later removed", async () => {
      const source = syntheticSource(0);
      const provider = providerOver(source);

      const before = await provider.getAvailability({ pickup: inZone, dropoff: inZone, pickupAt });
      expect(before.data.available).toBe(true);

      source.setData("operating_rules", { operating_rules: [] });
      const after = await provider.getAvailability({ pickup: inZone, dropoff: inZone, pickupAt });
      expect(after.data.available).toBe(false);
      expect(after.data.products).toEqual([]);
    });

    it("getQuotes prices the estimated fallback from the current tariff", async () => {
      const source = syntheticSource(0);
      const provider = providerOver(source);
      const large = (
        result: Awaited<ReturnType<NonNullable<typeof provider.getQuotes>>> | undefined,
      ) => result?.data.find((q) => q.productId === "large");

      const before = large(await provider.getQuotes?.(quoteRequest));
      // 3.50 rider + (8 km x 1.75) + (15 min x 0.65)
      expect(before?.fare).toEqual({ amount: 27.25, currency: "CAD", basis: "estimated" });

      source.setData("fares", tariff(2.75));
      source.waits[WAIT_URL] = 420;
      const after = large(await provider.getQuotes?.(quoteRequest));
      // 3.50 + (8 km x 2.75) + (15 min x 0.65)
      expect(after?.fare).toEqual({ amount: 35.25, currency: "CAD", basis: "estimated" });
      // Dynamic responses are fetched fresh by every operation.
      expect(after?.pickupEtaSeconds).toBe(420);
    });

    it("createHandoff follows a changed booking url", async () => {
      const source = syntheticSource(0);
      const provider = providerOver(source);
      const urlOf = async () => {
        const handoff = await provider.createHandoff({ pickup: inZone, dropoff: inZone, pickupAt });
        const url = new URL(handoff.webUrl);
        return url.origin + url.pathname;
      };

      expect(await urlOf()).toBe("https://feed.example/book");
      source.setData("booking_rules", {
        booking_rules: [
          {
            from_zone_ids: ["city"],
            booking_type: 0,
            booking_url: "https://feed.example/book-v2",
          },
        ],
      });
      expect(await urlOf()).toBe("https://feed.example/book-v2");
    });
  });

  describe("documents with a positive ttl follow the shared cache lifetime", () => {
    it("reuses them until they expire, then loads only the expired document", async () => {
      const clock = { now: 0 };
      const source = syntheticSource(3600);
      source.setTtl("gofs", 300);
      source.setTtl("operating_rules", 120);
      const provider = providerOver(source, ttlCache(clock));
      const request = { pickup: inZone, dropoff: inZone, pickupAt };

      expect((await provider.getAvailability(request)).data.available).toBe(true);
      expect(source.takeFetches()).toHaveLength(STATIC_FILE_COUNT);

      source.setData("operating_rules", { operating_rules: [] });
      clock.now += 60_000;
      expect((await provider.getAvailability(request)).data.available).toBe(true);
      expect(source.takeFetches()).toEqual([]);

      clock.now += 61_000;
      expect((await provider.getAvailability(request)).data.available).toBe(false);
      expect(source.takeFetches()).toEqual([STATIC_URLS.operating_rules]);
    });
  });

  describe("optional files", () => {
    it("are retried by a later operation once they recover", async () => {
      const clock = { now: 0 };
      const source = syntheticSource(3600);
      source.failing.add(STATIC_URLS.booking_rules);
      const provider = providerOver(source, ttlCache(clock));
      const request = { pickup: inZone, pickupAt };

      const degraded = await provider.getAvailability(request);
      expect(degraded.data.available).toBe(true);
      expect(degraded.data.bookingRules).toBeUndefined();
      expect(countOf(source.takeFetches(), STATIC_URLS.booking_rules)).toBe(1);

      source.failing.delete(STATIC_URLS.booking_rules);
      const recovered = await provider.getAvailability(request);
      expect(recovered.data.bookingRules?.infoUrl).toBe("https://feed.example/how-to-book");
      // Only the missing document is requested; cached mandatory files are kept.
      expect(source.takeFetches()).toEqual([STATIC_URLS.booking_rules]);
    });
  });

  describe("one operation", () => {
    it("quotes from one snapshot, loading each static document once", async () => {
      const source = syntheticSource(0);
      const provider = providerOver(source);
      // The feed changes after this quote's static files are in hand and its
      // realtime request is already on the wire.
      source.onRealtime = () => {
        source.onRealtime = undefined;
        source.setData("fares", tariff(2.75));
        source.setWaitEndpoint(WAIT_URL_V2);
      };

      const first = await provider.getQuotes?.(quoteRequest);
      const large = first?.data.find((q) => q.productId === "large");
      expect(large?.pickupEtaSeconds).toBe(600);
      expect(large?.fare?.amount).toBeCloseTo(27.25, 2);
      const firstFetches = source.takeFetches();
      for (const url of Object.values(STATIC_URLS)) expect(countOf(firstFetches, url)).toBe(1);
      expect(countOf(firstFetches, WAIT_URL)).toBe(1);
      expect(countOf(firstFetches, WAIT_URL_V2)).toBe(0);

      // The next operation takes the refreshed snapshot and endpoint.
      const second = await provider.getQuotes?.(quoteRequest);
      const refreshed = second?.data.find((q) => q.productId === "large");
      expect(refreshed?.pickupEtaSeconds).toBe(300);
      expect(refreshed?.fare?.amount).toBeCloseTo(35.25, 2);
      const secondFetches = source.takeFetches();
      for (const url of Object.values(STATIC_URLS)) expect(countOf(secondFetches, url)).toBe(1);
      expect(countOf(secondFetches, WAIT_URL_V2)).toBe(1);
    });

    it.each([
      ["getAvailability", "availability"],
      ["getQuotes", "quotes"],
    ] as const)(
      "%s loads the static files once on its out-of-area fallback",
      async (method, _kind) => {
        const source = syntheticSource(0);
        const provider = providerOver(source);

        const result = await provider[method]?.({ pickup: outOfZone, pickupAt });
        expect(result?.attributions[0]?.name).toBe("Example Taxi Registry");
        const fetches = source.takeFetches();
        expect(fetches).toHaveLength(STATIC_FILE_COUNT);
        expect(countOf(fetches, STATIC_URLS.gofs)).toBe(1);
      },
    );
  });

  describe("concurrent operations", () => {
    it("each keep the snapshot they loaded", async () => {
      const source = syntheticSource(0);
      const provider = providerOver(source);
      const reached = deferred();
      const release = deferred();
      // Quote A stops at its realtime request, after its static acquisition.
      source.onRealtime = async () => {
        source.onRealtime = undefined;
        reached.resolve();
        await release.promise;
      };

      const quoteA = provider.getQuotes?.(quoteRequest);
      await reached.promise;

      source.setData("fares", tariff(2.75));
      source.setData("service_brands", {
        service_brands: [
          { brand_id: "regular", brand_name: "Regular Ride", brand_color: "#0055AA" },
          { brand_id: "large", brand_name: "Large Ride Plus" },
        ],
      });
      source.setData("system_information", {
        language: "en",
        timezone: "America/Toronto",
        name: "Example Taxi Registry v2",
      });
      source.setWaitEndpoint(WAIT_URL_V2);

      const resultB = await provider.getQuotes?.(quoteRequest);
      release.resolve();
      const resultA = await quoteA;

      const largeA = resultA?.data.find((q) => q.productId === "large");
      expect(largeA?.product.name).toBe("Large Ride");
      expect(largeA?.pickupEtaSeconds).toBe(600);
      expect(largeA?.fare?.amount).toBeCloseTo(27.25, 2);
      expect(resultA?.attributions[0]?.name).toBe("Example Taxi Registry");

      const largeB = resultB?.data.find((q) => q.productId === "large");
      expect(largeB?.product.name).toBe("Large Ride Plus");
      expect(largeB?.pickupEtaSeconds).toBe(300);
      expect(largeB?.fare?.amount).toBeCloseTo(35.25, 2);
      expect(resultB?.attributions[0]?.name).toBe("Example Taxi Registry v2");
    });
  });

  describe("failures", () => {
    it("reject a mandatory-file failure and let a later operation retry", async () => {
      const source = syntheticSource(0);
      source.failing.add(STATIC_URLS.system_information);
      const provider = providerOver(source);
      const request = { pickup: inZone, pickupAt };

      await expect(provider.getAvailability(request)).rejects.toThrow("503");
      source.failing.delete(STATIC_URLS.system_information);
      expect((await provider.getAvailability(request)).data.available).toBe(true);
    });

    it("fall through to the upstream when the shared cache is unavailable", async () => {
      const source = syntheticSource(3600);
      const unavailable = {
        ...ttlCache({ now: 0 }),
        get: async () => {
          throw new Error("cache down");
        },
        set: async () => {
          throw new Error("cache down");
        },
      };
      const provider = providerOver(source, unavailable);
      const request = { pickup: inZone, pickupAt };

      expect((await provider.getAvailability(request)).data.available).toBe(true);
      expect((await provider.getAvailability(request)).data.available).toBe(true);
      expect(source.takeFetches()).toHaveLength(2 * STATIC_FILE_COUNT);
    });

    it("reuses the wall-clock formatter per feed timezone and throws RangeError on invalid timezones", async () => {
      const Original = Intl.DateTimeFormat;
      let constructed = 0;
      Intl.DateTimeFormat = new Proxy(Original, {
        construct(target, args, newTarget) {
          constructed += 1;
          return Reflect.construct(target, args, newTarget);
        },
      });
      try {
        const { provider } = providerWith();
        expect(
          (await provider.getAvailability({ pickup: inZone, dropoff: inZone })).data.available,
        ).toBe(true);
        expect(
          (await provider.getAvailability({ pickup: inZone, dropoff: inZone })).data.available,
        ).toBe(true);
        expect(constructed).toBe(1);

        const { provider: badProvider } = providerWith({
          "https://feed.example/system_information.json": {
            ...SYSTEM_INFORMATION,
            data: { ...SYSTEM_INFORMATION.data, timezone: "Not/A_Zone" },
          },
        });
        await expect(
          badProvider.getAvailability({ pickup: inZone, dropoff: inZone }),
        ).rejects.toThrow(RangeError);
      } finally {
        Intl.DateTimeFormat = Original;
      }
    });
  });
});
