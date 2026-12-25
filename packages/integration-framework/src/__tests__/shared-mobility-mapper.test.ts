import { mapMotisRentalSnapshot } from "@openmapx/mobility-core/motis-rentals";
import type {
  SharedMobilityStation,
  SharedMobilityVehicle,
} from "@openmapx/mobility-core/shared-mobility";
import { mergeMotisFirstInventory } from "@openmapx/mobility-core/shared-mobility-orchestrator";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import {
  mapStationToDetail,
  mapStationToResult,
  mapVehicleToDetail,
  mapVehicleToResult,
} from "../shared-mobility/mapper.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeStation(overrides?: Partial<SharedMobilityStation>): SharedMobilityStation {
  return {
    id: "station-1",
    name: "Test Station",
    coordinates: [13.41, 52.52],
    availableVehicles: 3,
    emptySlots: 7,
    vehicleTypes: ["bicycle"],
    isActive: true,
    sources: ["gbfs/test"],
    operator: "TestBikes",
    ...overrides,
  };
}

function makeVehicle(overrides?: Partial<SharedMobilityVehicle>): SharedMobilityVehicle {
  return {
    id: "vehicle-1",
    coordinates: [13.41, 52.52],
    formFactor: "scooter_standing",
    isReserved: false,
    isDisabled: false,
    sources: ["gbfs/lime"],
    operator: "Lime",
    ...overrides,
  };
}

/** Finds a row by its label token's `$t` key. Rows where the label is a plain
 * string fall back to direct comparison. */
function findRow(
  section: { rows?: unknown[][] } | undefined,
  keyOrLabel: string,
): unknown[] | undefined {
  return section?.rows?.find((r) => {
    const label = r[0];
    if (label && typeof label === "object" && "$t" in label) {
      return (label as { $t: string }).$t === keyOrLabel;
    }
    return label === keyOrLabel;
  });
}

function findSection<T extends { title: unknown }>(
  sections: T[],
  keyOrTitle: string,
): T | undefined {
  return sections.find((s) => {
    const t = s.title;
    if (t && typeof t === "object" && "$t" in t) {
      return (t as { $t: string }).$t === keyOrTitle;
    }
    return t === keyOrTitle;
  });
}

it("keeps MOTIS booking links and credits GBFS only for a retained platform link", () => {
  const motis = { sourceId: "primary", name: "Primary" };
  const gbfs = { sourceId: "gbfs", name: "GBFS" };
  const snapshot = mapMotisRentalSnapshot(
    {
      providers: [],
      providerGroups: [],
      vehicles: [],
      zones: [],
      stations: [
        {
          id: "one",
          providerId: "test",
          providerGroupId: "group",
          name: "Station",
          lat: 52.52,
          lon: 13.41,
          isRenting: true,
          isReturning: true,
          numVehiclesAvailable: 1,
          formFactors: ["BICYCLE"],
          vehicleTypesAvailable: { bike: 1 },
          vehicleDocksAvailable: {},
          bbox: [13.4, 52.5, 13.42, 52.53],
          rentalUriWeb: "https://primary.test/one",
        },
      ],
    },
    "motis-local",
    undefined,
    [],
    () => [motis],
  );
  const direct = makeStation({
    id: "gbfs/test/one",
    systemId: "test",
    nativeId: "one",
    rentalUris: {
      web: "https://direct.test/one",
      ios: "app://ios/one",
      android: "app://android/one",
    },
    contributors: [gbfs],
  });
  const ignored = {
    ...direct,
    sources: ["other"],
    contributors: [{ sourceId: "other", name: "Other" }],
    rentalUris: { ios: "app://other/one" },
  };
  const { stations } = mergeMotisFirstInventory(snapshot, [
    { stations: [direct, ignored], vehicles: [] },
  ]);
  const [station] = stations;
  assert.isDefined(station);
  const detail = mapStationToDetail(station);
  expect(detail.actions?.primaryRental).toMatchObject({
    web: "https://primary.test/one",
    ios: "app://ios/one",
    android: "app://android/one",
  });
  expect(detail.contributors).toEqual([motis, gbfs]);
  expect(detail.sources).toEqual(["test", "gbfs/test"]);
  expect(snapshot.stations[0]?.rentalUris?.ios).toBeUndefined();
});

describe("mapStationToResult", () => {
  describe("variant computation", () => {
    it("returns 'available' when availableVehicles > 0 and emptySlots > 0", () => {
      const station = makeStation({ availableVehicles: 3, emptySlots: 7 });
      const result = mapStationToResult(station);
      expect(result.variant).toBe("available");
      expect(result.status).toBe("available");
    });

    it("returns 'empty' when availableVehicles = 0 and emptySlots > 0", () => {
      const station = makeStation({ availableVehicles: 0, emptySlots: 10 });
      const result = mapStationToResult(station);
      expect(result.variant).toBe("empty");
      expect(result.status).toBe("empty");
    });

    it("returns 'full' when availableVehicles > 0 and emptySlots = 0", () => {
      const station = makeStation({ availableVehicles: 10, emptySlots: 0 });
      const result = mapStationToResult(station);
      expect(result.variant).toBe("full");
      expect(result.status).toBe("full");
    });

    it("returns 'inactive' when isActive = false", () => {
      const station = makeStation({ isActive: false, availableVehicles: 5, emptySlots: 5 });
      const result = mapStationToResult(station);
      expect(result.variant).toBe("inactive");
      expect(result.status).toBe("inactive");
    });

    it("inactive takes priority over empty/full", () => {
      const station = makeStation({ isActive: false, availableVehicles: 0, emptySlots: 0 });
      const result = mapStationToResult(station);
      expect(result.variant).toBe("inactive");
    });
  });

  describe("result fields", () => {
    it("maps all standard fields correctly", () => {
      const station = makeStation();
      const result = mapStationToResult(station);

      expect(result.id).toBe("s:station-1");
      expect(result.kind).toBe("station");
      expect(result.name).toBe("Test Station");
      expect(result.coordinates).toEqual([13.41, 52.52]);
      expect(result.source).toBe("gbfs/test");
      expect(result.operator).toBe("TestBikes");
    });

    it("includes sortValues with available count and slots", () => {
      const station = makeStation({ availableVehicles: 5, emptySlots: 3 });
      const result = mapStationToResult(station);
      expect(result.sortValues).toEqual({ available: 5, slots: 3 });
    });

    it("defaults slots to 0 when emptySlots is undefined", () => {
      const station = makeStation({ emptySlots: undefined });
      const result = mapStationToResult(station);
      expect(result.sortValues?.slots).toBe(0);
    });

    it("maps branding and map context when Entur metadata is present", () => {
      const result = mapStationToResult(
        makeStation({
          systemId: "voioslo",
          vehicleTypeIds: ["bike-type"],
          branding: {
            name: "Voi",
            legalName: "Voi Technology",
            logoUrl: "https://cdn.example.com/voi.svg",
            color: "#F4A300",
          },
        }),
      );

      expect(result.branding).toMatchObject({
        name: "Voi",
        legalName: "Voi Technology",
        logoUrl: "https://cdn.example.com/voi.svg",
        color: "#F4A300",
      });
      expect(result.mapContext).toEqual({
        systemIds: ["voioslo"],
        vehicleTypeIds: ["bike-type"],
        formFactors: ["bicycle"],
      });
    });
  });

  describe("summary", () => {
    it("emits a summary.available token with the available count", () => {
      const result = mapStationToResult(makeStation({ availableVehicles: 5 }));
      expect(result.summary).toEqual({ $t: "summary.available", values: { count: 5 } });
    });

    it("emits zero counts unchanged for the ICU plural rule to render", () => {
      const result = mapStationToResult(makeStation({ availableVehicles: 0 }));
      expect(result.summary).toEqual({ $t: "summary.available", values: { count: 0 } });
    });

    it("does not include slot or access information on the result card", () => {
      // Slot counts and access methods now live in the station-detail
      // Availability table where they can be resolved per-integration; the
      // result card summary stays a single token to avoid client-side
      // concatenation of locale fragments.
      const result = mapStationToResult(
        makeStation({ availableVehicles: 2, emptySlots: 4, accessMethod: "Chipkarte" }),
      );
      expect(result.summary).toEqual({ $t: "summary.available", values: { count: 2 } });
    });
  });
});

describe("station without published availability", () => {
  const staticStation = () =>
    makeStation({
      availableVehicles: undefined,
      isActive: undefined,
      emptySlots: undefined,
      capacity: 3,
      vehicleTypes: ["car"],
    });

  it("is neither empty nor inactive", () => {
    const result = mapStationToResult(staticStation());
    expect(result.variant).toBe("unknown");
    expect(result.status).toBe("unknown");
  });

  it("summarises the vehicles the station holds instead of an availability count", () => {
    expect(mapStationToResult(staticStation()).summary).toEqual({
      $t: "summary.capacity",
      values: { count: 3 },
    });
  });

  it("omits the summary when neither availability nor capacity is known", () => {
    expect(
      mapStationToResult(makeStation({ availableVehicles: undefined, capacity: undefined }))
        .summary,
    ).toBeUndefined();
  });

  it("leaves the available sort value unset so the station sorts after known counts", () => {
    expect(mapStationToResult(staticStation()).sortValues).not.toHaveProperty("available");
  });

  it("says availability is not published instead of showing a number", () => {
    const section = findSection(
      mapStationToDetail(staticStation()).sections,
      "shared.section.availability",
    );
    expect(findRow(section, "row.availableVehicles")?.[1]).toEqual({
      $t: "value.availabilityNotPublished",
    });
    expect(findRow(section, "row.totalCapacity")?.[1]).toBe(3);
  });

  it("still marks a station inactive when the source says so", () => {
    expect(
      mapStationToResult(makeStation({ availableVehicles: undefined, isActive: false })).variant,
    ).toBe("inactive");
  });
});

describe("mapVehicleToResult", () => {
  describe("variant computation", () => {
    it("returns 'reserved' when isReserved = true", () => {
      const vehicle = makeVehicle({ isReserved: true });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("reserved");
      expect(result.status).toBe("reserved");
    });

    it("returns 'disabled' when isDisabled = true", () => {
      const vehicle = makeVehicle({ isDisabled: true });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("disabled");
      expect(result.status).toBe("disabled");
    });

    it("disabled takes priority over reserved", () => {
      const vehicle = makeVehicle({ isDisabled: true, isReserved: true });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("disabled");
    });

    it("returns 'low_battery' when battery < 20", () => {
      const vehicle = makeVehicle({ batteryLevel: 15 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("low_battery");
    });

    it("returns 'medium_battery' when battery >= 20 and < 80", () => {
      const vehicle = makeVehicle({ batteryLevel: 50 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("medium_battery");
    });

    it("returns 'medium_battery' at exactly 20", () => {
      const vehicle = makeVehicle({ batteryLevel: 20 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("medium_battery");
    });

    it("returns 'high_battery' when battery >= 80", () => {
      const vehicle = makeVehicle({ batteryLevel: 80 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("high_battery");
    });

    it("returns 'high_battery' at 100", () => {
      const vehicle = makeVehicle({ batteryLevel: 100 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("high_battery");
    });

    it("returns 'available' when no battery and not reserved/disabled", () => {
      const vehicle = makeVehicle({ batteryLevel: undefined });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("available");
    });

    it("returns 'low_battery' at exactly 0", () => {
      const vehicle = makeVehicle({ batteryLevel: 0 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("low_battery");
    });

    it("returns 'low_battery' at 19", () => {
      const vehicle = makeVehicle({ batteryLevel: 19 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("low_battery");
    });

    it("returns 'medium_battery' at 79", () => {
      const vehicle = makeVehicle({ batteryLevel: 79 });
      const result = mapVehicleToResult(vehicle);
      expect(result.variant).toBe("medium_battery");
    });
  });

  describe("result fields", () => {
    it("maps all standard fields correctly", () => {
      const vehicle = makeVehicle();
      const result = mapVehicleToResult(vehicle);

      expect(result.id).toBe("v:vehicle-1");
      expect(result.kind).toBe("vehicle");
      expect(result.coordinates).toEqual([13.41, 52.52]);
      expect(result.source).toBe("gbfs/lime");
      expect(result.operator).toBe("Lime");
    });

    it("names a vehicle by its operator and form factor in the reader's language", () => {
      const result = mapVehicleToResult(
        makeVehicle({ operator: "Lime", formFactor: "scooter_standing", typeName: "Lime 4" }),
      );
      expect(result.name).toBe("");
      expect(result.fallbackName).toEqual({
        $t: "vehicleName",
        values: { operator: "Lime", vehicle: { $t: "value.formFactor.scooter_standing" } },
      });
    });

    it("names a vehicle without an operator by its form factor", () => {
      const result = mapVehicleToResult(
        makeVehicle({ operator: undefined, formFactor: "bicycle" }),
      );
      expect(result.name).toBe("");
      expect(result.fallbackName).toEqual({ $t: "value.formFactor.bicycle" });
    });

    it("names a car by its model", () => {
      const car = makeVehicle({ operator: "Getaround", formFactor: "car", typeName: "VW up!" });
      expect(mapVehicleToResult(car)).toMatchObject({ name: "VW up!", operator: "Getaround" });
      expect(mapVehicleToResult(car)).not.toHaveProperty("fallbackName");
      expect(mapVehicleToDetail(car).name).toBe("VW up!");
    });

    it("includes battery in sortValues when present", () => {
      const result = mapVehicleToResult(makeVehicle({ batteryLevel: 75 }));
      expect(result.sortValues?.battery).toBe(75);
    });

    it("includes range in sortValues when present", () => {
      const result = mapVehicleToResult(makeVehicle({ rangeMeters: 12000 }));
      expect(result.sortValues?.range).toBe(12000);
    });

    it("sortValues is empty object when no battery or range", () => {
      const result = mapVehicleToResult(
        makeVehicle({ batteryLevel: undefined, rangeMeters: undefined }),
      );
      expect(result.sortValues).toEqual({});
    });

    it("maps vehicle branding and map context when Entur metadata is present", () => {
      const result = mapVehicleToResult(
        makeVehicle({
          systemId: "bilkollektivet",
          vehicleTypeId: "car-type",
          branding: {
            name: "Bilkollektivet",
            legalName: "Bilkollektivet SA",
            logoUrl: "https://cdn.example.com/bil.svg",
          },
          vehicleIconUrl: "https://cdn.example.com/car-icon.svg",
        }),
      );

      expect(result.branding).toMatchObject({
        name: "Bilkollektivet",
        legalName: "Bilkollektivet SA",
        logoUrl: "https://cdn.example.com/bil.svg",
        imageUrl: "https://cdn.example.com/car-icon.svg",
      });
      expect(result.mapContext).toEqual({
        systemIds: ["bilkollektivet"],
        vehicleTypeIds: ["car-type"],
        formFactors: ["scooter_standing"],
      });
    });
  });

  describe("summary", () => {
    it("emits a battery format token when only battery is known", () => {
      const result = mapVehicleToResult(makeVehicle({ batteryLevel: 75 }));
      expect(result.summary).toEqual({ $t: "format.batteryPercent", values: { value: 75 } });
    });

    it("emits a distance format token when only range is known", () => {
      const result = mapVehicleToResult(makeVehicle({ rangeMeters: 12000 }));
      expect(result.summary).toEqual({ $t: "format.distanceKm", values: { value: 12 } });
    });

    it("emits the combined battery+range token when both are known", () => {
      // Compound combos resolve against the consuming integration's
      // `summary.batteryRange` template so the separator/unit are
      // locale-correct — no English literal crosses the contract.
      const result = mapVehicleToResult(makeVehicle({ batteryLevel: 80, rangeMeters: 25000 }));
      expect(result.summary).toEqual({
        $t: "summary.batteryRange",
        values: { battery: 80, km: 25 },
      });
    });

    it("returns undefined summary when no battery or range", () => {
      const result = mapVehicleToResult(
        makeVehicle({ batteryLevel: undefined, rangeMeters: undefined }),
      );
      expect(result.summary).toBeUndefined();
    });
  });
});

describe("mapStationToDetail", () => {
  it("includes Availability section with vehicle count", () => {
    const detail = mapStationToDetail(makeStation());
    const section = findSection(detail.sections, "shared.section.availability");
    expect(section).toBeDefined();
    expect(section?.type).toBe("table");
    expect(section?.sectionIcon).toBe("info");
    expect(findRow(section, "row.availableVehicles")?.[1]).toBe(3);
  });

  it("includes empty slots in Availability when defined", () => {
    const detail = mapStationToDetail(makeStation({ emptySlots: 7 }));
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "row.emptySlots")?.[1]).toBe(7);
  });

  it("omits empty slots from Availability when undefined", () => {
    const detail = mapStationToDetail(makeStation({ emptySlots: undefined }));
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "row.emptySlots")).toBeUndefined();
  });

  it("includes capacity in Availability when defined", () => {
    const detail = mapStationToDetail(makeStation({ capacity: 20 }));
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "row.totalCapacity")?.[1]).toBe(20);
  });

  it("maps stationType 'fixed' to a fixedStation token", () => {
    const detail = mapStationToDetail(makeStation({ stationType: "fixed" }));
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "shared.row.type")?.[1]).toEqual({ $t: "value.fixedStation" });
  });

  it("maps stationType 'free' to a freefloatingZone token", () => {
    const detail = mapStationToDetail(makeStation({ stationType: "free" }));
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "shared.row.type")?.[1]).toEqual({ $t: "value.freefloatingZone" });
  });

  it("includes pricing summary in Availability when present", () => {
    const detail = mapStationToDetail(makeStation({ pricingSummary: "from 1.50 €/h" }));
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "row.pricing")?.[1]).toBe("from 1.50 €/h");
  });

  it("keeps rent and return state separate and localizes the return constraint", () => {
    const detail = mapStationToDetail(
      makeStation({ isRenting: true, isReturning: false, returnConstraint: "any_station" }),
    );
    const section = findSection(detail.sections, "shared.section.availability");
    expect(findRow(section, "row.renting")?.[1]).toEqual({ $t: "value.yes" });
    expect(findRow(section, "row.returning")?.[1]).toEqual({ $t: "value.no" });
    expect(findRow(section, "row.returnConstraint")?.[1]).toEqual({
      $t: "value.returnConstraint.any_station",
    });
  });

  it("renders provider, group, membership, system URL, and cross street", () => {
    const detail = mapStationToDetail(
      makeStation({
        providerName: "Example Bikes",
        providerGroupName: "Example Mobility",
        providerUrl: "https://example.test",
        purchaseUrl: "https://example.test/join",
        crossStreet: "Central Avenue",
      }),
    );
    const section = findSection(detail.sections, "section.provider");
    expect(findRow(section, "row.provider")?.[1]).toBe("Example Bikes");
    expect(findRow(section, "row.providerGroup")?.[1]).toBe("Example Mobility");
    expect(findRow(section, "row.systemWebsite")?.[1]).toBe("https://example.test");
    expect(findRow(section, "row.membership")?.[1]).toBe("https://example.test/join");
    expect(findRow(section, "row.crossStreet")?.[1]).toBe("Central Avenue");
  });

  it("promotes native rental and station-area actions", () => {
    const detail = mapStationToDetail(
      makeStation({
        rentalUris: { web: "https://example.test", ios: "example://station" },
        stationArea: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 0],
            ],
          ],
        },
      }),
    );
    expect(detail.actions).toEqual({
      primaryRental: {
        label: { $t: "action.openRentalApp" },
        web: "https://example.test",
        ios: "example://station",
      },
      mapContext: {
        label: { $t: "action.showServiceArea" },
        contextId: "station-area:station-1",
      },
    });
  });

  it("includes Transit section when transitInfo has lines", () => {
    const detail = mapStationToDetail(
      makeStation({ transitInfo: { lines: "U5, U8", stops: "Alexanderplatz" } }),
    );
    const section = findSection(detail.sections, "section.transit");
    expect(section).toBeDefined();
    expect(section?.sectionIcon).toBe("directions_bus");
    expect(findRow(section, "row.busLines")?.[1]).toBe("U5, U8");
    expect(findRow(section, "row.nearestStops")?.[1]).toBe("Alexanderplatz");
  });

  it("omits Transit section when no transitInfo", () => {
    const detail = mapStationToDetail(makeStation({ transitInfo: undefined }));
    expect(findSection(detail.sections, "section.transit")).toBeUndefined();
  });

  it("lists the kinds of vehicles at the station, the most available first", () => {
    const detail = mapStationToDetail(
      makeStation({
        vehicleTypes: ["car"],
        vehicleTypeDetails: [
          { id: "1", name: "Renault Trafic", formFactor: "car", available: 0 },
          {
            id: "2",
            name: "VW up!",
            formFactor: "car",
            available: 1,
            propulsion: "electric",
            riderCapacity: 4,
            accessories: ["air_conditioning", "heated_seats"],
            co2PerKm: 0,
          },
          { id: "3", name: "", formFactor: "car", co2PerKm: 120 },
        ],
      }),
    );
    const section = findSection(detail.sections, "section.vehicleDetails");
    expect(section).toMatchObject({ rowLayout: "pricing", sectionIcon: "directions_car" });
    expect(section?.rows).toEqual([
      [
        "VW up!",
        { $t: "summary.available", values: { count: 1 } },
        {
          $t: "format.join",
          values: {
            head: { $t: "value.propulsionKind.electric" },
            tail: {
              $t: "format.join",
              values: {
                head: { $t: "format.seats", values: { count: 4 } },
                tail: {
                  $t: "format.join",
                  values: {
                    head: { $t: "value.accessory.air_conditioning" },
                    // An accessory the catalog does not know stays readable.
                    tail: {
                      $t: "format.join",
                      values: { head: "heated seats", tail: { $t: "value.zeroEmissions" } },
                    },
                  },
                },
              },
            },
          },
        },
      ],
      ["Renault Trafic", { $t: "summary.available", values: { count: 0 } }, ""],
      [{ $t: "value.formFactor.car" }, "", { $t: "format.co2PerKm", values: { value: 120 } }],
    ]);
  });

  it("adds up the vehicles of one kind that a source lists under several IDs", () => {
    const type = { name: "VW up!", formFactor: "car" } as const;
    const detail = mapStationToDetail(
      makeStation({
        vehicleTypeDetails: [
          { ...type, id: "1", accessories: ["navigation", "automatic"], available: 2 },
          { ...type, id: "2", accessories: ["automatic", "navigation"] },
          { ...type, id: "3", accessories: ["automatic", "navigation"], available: 1 },
        ],
      }),
    );
    expect(findSection(detail.sections, "section.vehicleDetails")?.rows).toEqual([
      [
        "VW up!",
        { $t: "summary.available", values: { count: 3 } },
        {
          $t: "format.join",
          values: {
            head: { $t: "value.accessory.automatic" },
            tail: { $t: "value.accessory.navigation" },
          },
        },
      ],
    ]);
  });

  it("leaves out a single kind of vehicle the source says nothing about", () => {
    const detail = mapStationToDetail(
      makeStation({ vehicleTypeDetails: [{ name: "", formFactor: "bicycle", available: 4 }] }),
    );
    expect(findSection(detail.sections, "section.vehicleDetails")).toBeUndefined();
  });

  it("falls back to Vehicle Classes list when no vehicleTypeDetails", () => {
    const detail = mapStationToDetail(
      makeStation({
        vehicleTypeDetails: undefined,
        vehicleClassNames: ["Mini", "Kombi", "Estate"],
      }),
    );
    const section = findSection(detail.sections, "section.vehicleClasses");
    expect(section).toBeDefined();
    expect(section?.type).toBe("list");
    expect(section?.items).toEqual(["Mini", "Kombi", "Estate"]);
  });

  it("includes Pricing section with formatted rates", () => {
    const detail = mapStationToDetail(
      makeStation({
        pricingDetails: [
          {
            name: "Standard",
            currency: "EUR",
            flatRate: 1.5,
            perKmRate: 0.28,
            perHourRate: 1.9,
          },
        ],
      }),
    );
    const section = findSection(detail.sections, "shared.section.pricing");
    expect(section).toBeDefined();
    expect(section?.type).toBe("pricing");
    expect(section?.sectionIcon).toBe("payments");
    expect(section?.collapsed).toBe(true);
    expect(section?.pricingPlans?.[0]).toEqual({
      name: "Standard",
      currency: "EUR",
      unlockFee: 1.5,
      perKm: 0.28,
      perHour: 1.9,
      description: undefined,
      free: false,
    });
  });

  it("shows 'Free' when pricing has no rates", () => {
    const detail = mapStationToDetail(
      makeStation({
        pricingDetails: [{ name: "Free Plan", currency: "EUR" }],
      }),
    );
    const section = findSection(detail.sections, "shared.section.pricing");
    expect(section?.type).toBe("pricing");
    expect(section?.pricingPlans?.[0]).toEqual({
      name: "Free Plan",
      currency: "EUR",
      description: undefined,
      free: true,
      unlockFee: undefined,
      perKm: undefined,
      perHour: undefined,
    });
  });

  it("includes Book section with rental URIs", () => {
    const detail = mapStationToDetail(
      makeStation({
        rentalUris: {
          web: "https://book.example.com",
          android: "android://example",
          ios: "ios://example",
        },
      }),
    );
    const section = findSection(detail.sections, "section.book");
    expect(section).toBeDefined();
    expect(section?.sectionIcon).toBe("open_in_new");
    expect(section?.rows).toEqual([
      [{ $t: "row.web" }, "https://book.example.com"],
      [{ $t: "row.android" }, "android://example"],
      [{ $t: "row.ios" }, "ios://example"],
    ]);
  });

  it("includes Directions section when locationHint is present", () => {
    const detail = mapStationToDetail(makeStation({ locationHint: "Behind the train station" }));
    const section = findSection(detail.sections, "section.directions");
    expect(section).toBeDefined();
    expect(section?.type).toBe("text");
    expect(section?.content).toBe("Behind the train station");
  });

  it("includes Notes section when operatorNotes is present", () => {
    const detail = mapStationToDetail(makeStation({ operatorNotes: "Return with full tank" }));
    const section = findSection(detail.sections, "section.notes");
    expect(section).toBeDefined();
    expect(section?.type).toBe("text");
    expect(section?.content).toBe("Return with full tank");
  });

  it("maps detail-level fields correctly", () => {
    const detail = mapStationToDetail(
      makeStation({
        address: { street: "Hauptstr. 1", city: "Berlin", postcode: "10115", country: "DE" },
        operator: "TestBikes",
        website: "https://testbikes.example.com",
        accessMethod: "App",
      }),
    );

    expect(detail.id).toBe("s:station-1");
    expect(detail.sources).toEqual(["gbfs/test"]);
    expect(detail.name).toBe("Test Station");
    expect(detail.coordinates).toEqual([13.41, 52.52]);
    expect(detail.address).toEqual({
      line1: "Hauptstr. 1",
      town: "Berlin",
      postcode: "10115",
      country: "DE",
    });
    expect(detail.operator).toEqual({
      name: "TestBikes",
      url: "https://testbikes.example.com",
    });
    // usageInfo.type emits the format.accessMethod token; the client resolver
    // interpolates the raw access method against the integration catalog.
    expect(detail.usageInfo).toEqual({
      type: { $t: "format.accessMethod", values: { method: "App" } },
    });
  });

  it("omits address when station has no address", () => {
    const detail = mapStationToDetail(makeStation({ address: undefined }));
    expect(detail.address).toBeUndefined();
  });

  it("omits operator when station has no operator", () => {
    const detail = mapStationToDetail(makeStation({ operator: undefined }));
    expect(detail.operator).toBeUndefined();
  });

  it("omits usageInfo when station has no accessMethod", () => {
    const detail = mapStationToDetail(makeStation({ accessMethod: undefined }));
    expect(detail.usageInfo).toBeUndefined();
  });
});

describe("mapVehicleToDetail", () => {
  it("includes Vehicle Info section with type and status tokens", () => {
    const detail = mapVehicleToDetail(makeVehicle({ formFactor: "scooter_standing" }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(section).toBeDefined();
    expect(section?.type).toBe("table");
    expect(section?.sectionIcon).toBe("info");
    expect(findRow(section, "shared.row.type")?.[1]).toEqual({
      $t: "value.formFactor.scooter_standing",
    });
    expect(findRow(section, "shared.row.status")?.[1]).toEqual({ $t: "value.available" });
  });

  it("shows propulsion as a token when defined", () => {
    const detail = mapVehicleToDetail(makeVehicle({ propulsion: "electric" }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "row.propulsion")?.[1]).toEqual({
      $t: "value.propulsionKind.electric",
    });
  });

  it("omits propulsion row when undefined", () => {
    const detail = mapVehicleToDetail(makeVehicle({ propulsion: undefined }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "row.propulsion")).toBeUndefined();
  });

  it("shows battery percentage as a format token when defined", () => {
    const detail = mapVehicleToDetail(makeVehicle({ batteryLevel: 85 }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "row.battery")?.[1]).toEqual({
      $t: "format.batteryPercent",
      values: { value: 85 },
    });
  });

  it("shows range as a format token in km when defined", () => {
    const detail = mapVehicleToDetail(makeVehicle({ rangeMeters: 15500 }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "row.range")?.[1]).toEqual({
      $t: "format.distanceKm",
      values: { value: 15.5 },
    });
  });

  it("renders vehicle return constraints and provider membership", () => {
    const detail = mapVehicleToDetail(
      makeVehicle({
        returnConstraint: "roundtrip_station",
        providerName: "Example Cars",
        providerGroupName: "Example Mobility",
        providerUrl: "https://example.test",
        purchaseUrl: "https://example.test/join",
      }),
    );
    const info = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(info, "row.returnConstraint")?.[1]).toEqual({
      $t: "value.returnConstraint.roundtrip_station",
    });
    const provider = findSection(detail.sections, "section.provider");
    expect(findRow(provider, "row.provider")?.[1]).toBe("Example Cars");
    expect(findRow(provider, "row.membership")?.[1]).toBe("https://example.test/join");
  });

  it("status shows Reserved token when isReserved", () => {
    const detail = mapVehicleToDetail(makeVehicle({ isReserved: true }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "shared.row.status")?.[1]).toEqual({ $t: "value.reserved" });
  });

  it("status shows Disabled token when isDisabled", () => {
    const detail = mapVehicleToDetail(makeVehicle({ isDisabled: true }));
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "shared.row.status")?.[1]).toEqual({ $t: "value.disabled" });
  });

  it("maps detail-level fields correctly", () => {
    const detail = mapVehicleToDetail(
      makeVehicle({ operator: "Lime", formFactor: "scooter_standing" }),
    );
    expect(detail.id).toBe("v:vehicle-1");
    expect(detail.sources).toEqual(["gbfs/lime"]);
    expect(detail.name).toBe("");
    expect(detail.fallbackName).toEqual({
      $t: "vehicleName",
      values: { operator: "Lime", vehicle: { $t: "value.formFactor.scooter_standing" } },
    });
    expect(detail.coordinates).toEqual([13.41, 52.52]);
    expect(detail.operator).toEqual({ name: "Lime" });
  });

  it("propulsion row emits the corresponding propulsionKind token for every known kind", () => {
    const propulsions: SharedMobilityVehicle["propulsion"][] = [
      "human",
      "electric_assist",
      "electric",
      "combustion",
      "combustion_diesel",
      "hybrid",
      "plug_in_hybrid",
      "hydrogen_fuel_cell",
    ];

    for (const propulsion of propulsions) {
      const detail = mapVehicleToDetail(makeVehicle({ propulsion }));
      const section = findSection(detail.sections, "section.vehicleInfo");
      expect(findRow(section, "row.propulsion")?.[1]).toEqual({
        $t: `value.propulsionKind.${propulsion}`,
      });
    }
  });

  it("handles missing optional fields gracefully", () => {
    const detail = mapVehicleToDetail(
      makeVehicle({
        operator: undefined,
        propulsion: undefined,
        batteryLevel: undefined,
        rangeMeters: undefined,
      }),
    );
    expect(detail.fallbackName).toEqual({ $t: "value.formFactor.scooter_standing" });
    expect(detail.operator).toBeUndefined();
    const section = findSection(detail.sections, "section.vehicleInfo");
    expect(findRow(section, "row.propulsion")).toBeUndefined();
    expect(findRow(section, "row.battery")).toBeUndefined();
    expect(findRow(section, "row.range")).toBeUndefined();
    // Status should still be present
    expect(findRow(section, "shared.row.status")?.[1]).toEqual({ $t: "value.available" });
  });
});

it("retains every source and captured contributor through shared station and vehicle mapping", () => {
  const receipt = { sourceId: "gbfs", name: "GBFS", attributionText: "Required notice" };
  const station = makeStation({ sources: ["transitous", "gbfs"], contributors: [receipt] });
  const vehicle = makeVehicle({ sources: ["transitous", "gbfs"], contributors: [receipt] });
  for (const result of [mapStationToResult(station), mapVehicleToResult(vehicle)]) {
    expect(result.sources).toEqual(["transitous", "gbfs"]);
    expect(result.contributors).toEqual([receipt]);
  }
  expect(mapStationToDetail(station).contributors).toEqual([receipt]);
  expect(mapVehicleToDetail(vehicle).contributors).toEqual([receipt]);
});
