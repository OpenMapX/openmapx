import { isI18nToken, resolveToken, sharedStrings } from "@openmapx/integration-framework/strings";
import { nth } from "@openmapx/integration-framework/testing";
import type { FuelProduct, FuelStation } from "@openmapx/mobility-core/fuel";
import { describe, expect, it } from "vitest";
import { comparisonGrade, mapFuelStationToDetail, mapFuelStationToResult } from "../mapper.js";
import de from "../strings/de.json";
import en from "../strings/en.json";

/** OpenConditions' `fuel_grade` vocabulary: every grade a provider can hand over. */
const OC_FUEL_GRADES = [
  "e5",
  "e10",
  "sp98",
  "e85",
  "diesel",
  "diesel_premium",
  "hvo100",
  "b7",
  "b10",
  "b100",
  "lpg",
  "cng",
  "lng",
  "h2_350",
  "h2_700",
  "adblue",
  "ethanol",
  "kerosene",
  "e25",
  "renewable_petrol",
  "agricultural_diesel",
  "methanol",
  "ammonia",
  "e5_premium",
  "sp98_e10",
  "cng_bio",
  "lng_bio",
  "sp100",
  "b20",
  "b30",
];

function text(token: unknown, locale = "en"): string {
  if (!isI18nToken(token)) return String(token);
  return resolveToken(token, {
    locale,
    fallbackLocale: "en",
    shared: sharedStrings,
    integration: { en, de },
  });
}

/** The no-break space ICU puts between a German amount and its symbol. */
const NB = " ";

const AT = "2026-10-01T08:00:00Z";

function product(over: Partial<FuelProduct> & Pick<FuelProduct, "grade">): FuelProduct {
  return { key: over.grade, per: "L", available: true, ...over };
}

function eur(amount: number): FuelProduct["price"] {
  return { amount, currency: "EUR" };
}

function makeStation(overrides: Partial<FuelStation> = {}): FuelStation {
  return {
    id: "oc:feature:de-mtsk-prices:abc",
    name: "Test Station",
    coordinates: [11.5, 48.5],
    products: [
      product({ grade: "diesel", price: eur(1.559), priceAt: AT }),
      product({ grade: "e5", price: eur(1.699), priceAt: AT }),
      product({ grade: "e10", price: eur(1.639), priceAt: AT }),
    ],
    productsComplete: false,
    sources: ["de-mtsk-prices"],
    attributions: [{ sourceId: "de-mtsk-prices", name: "MTS-K" }],
    ...overrides,
  };
}

describe("mapFuelStationToResult", () => {
  it.each(["constructor", "__proto__"])(
    "stores %s as an own grade with the lowest price",
    (grade) => {
      const result = mapFuelStationToResult(
        makeStation({
          products: [product({ grade, price: eur(1.7) }), product({ grade, price: eur(1.5) })],
        }),
      );
      expect(Object.getOwnPropertyDescriptor(result.sortValues, grade)).toMatchObject({
        enumerable: true,
        value: 1.5,
      });
    },
  );

  it("sorts each grade by its lowest self-service or standard per-litre price", () => {
    const result = mapFuelStationToResult(
      makeStation({
        products: [
          product({ key: "diesel:self", grade: "diesel", service: "self", price: eur(1.599) }),
          product({ key: "diesel:served", grade: "diesel", service: "served", price: eur(1.399) }),
          product({ key: "diesel", grade: "diesel", price: eur(1.649) }),
          product({ grade: "cng", per: "kg", price: eur(1.199) }),
          product({ grade: "e5", price: { amount: 1.9, currency: "CHF" } }),
          product({ grade: "e10", price: eur(1.689) }),
        ],
      }),
    );

    expect(result.sortValues).toEqual({ diesel: 1.599, e10: 1.689 });
    expect(result.currency).toBe("EUR");
  });

  it("summarises the six summary grades as a token", () => {
    const result = mapFuelStationToResult(makeStation());
    expect(isI18nToken(result.summary)).toBe(true);
    expect(text(result.summary)).toBe("D €1.559, E5 €1.699, E10 €1.639");
    expect(text(result.summary, "de")).toBe(`D 1,559${NB}€, E5 1,699${NB}€, E10 1,639${NB}€`);
  });

  it("summarises served and per-kg prices too, with their unit, but sorts by neither", () => {
    const served = mapFuelStationToResult(
      makeStation({
        products: [product({ grade: "e5", service: "served", price: eur(1.899), priceAt: AT })],
      }),
    );
    expect(served.sortValues).toBeUndefined();
    expect(text(served.summary)).toBe("E5 €1.899");

    const gas = mapFuelStationToResult(
      makeStation({
        products: [
          product({ grade: "cng", per: "kg", price: eur(1.299), priceAt: AT }),
          product({ grade: "lng", per: "kg", price: eur(1.459), priceAt: AT }),
        ],
      }),
    );
    expect(gas.sortValues).toBeUndefined();
    expect(text(gas.summary)).toBe("CNG €1.299/kg, LNG €1.459/kg");

    // A self-service price is the grade's summary; the served one only stands in.
    const both = mapFuelStationToResult(
      makeStation({
        products: [
          product({ key: "diesel:served", grade: "diesel", service: "served", price: eur(1.699) }),
          product({ key: "diesel:self", grade: "diesel", service: "self", price: eur(1.599) }),
          product({ grade: "cng", per: "kg", price: eur(1.299) }),
        ],
      }),
    );
    expect(both.sortValues).toEqual({ diesel: 1.599 });
    expect(text(both.summary)).toBe("D €1.599, CNG €1.299/kg");
  });

  it("a lorry-only grade summary uses the translated HGV suffix", () => {
    const station = (...products: FuelProduct[]) =>
      mapFuelStationToResult(makeStation({ products }));
    const lorry = (grade: string, per: FuelProduct["per"] = "L") =>
      product({ grade, vehicleScope: "hgv", per, price: eur(1.489) });
    const mixed = station(lorry("diesel"), product({ grade: "e5", price: eur(1.699) })).summary;
    expect(text(mixed, "en")).toBe("E5 €1.699, D €1.489 (HGV)");
    expect(text(mixed, "de")).toBe(`E5 1,699${NB}€, D 1,489${NB}€ (Lkw)`);
    const only = station(lorry("diesel")).summary;
    expect(text(only, "en")).toBe("D €1.489 (HGV)");
    expect(text(only, "de")).toBe(`D 1,489${NB}€ (Lkw)`);
    const lng = station(lorry("lng", "kg")).summary;
    expect(text(lng, "de")).toBe(`LNG 1,489${NB}€/kg (Lkw)`);
    expect(text(lng, "de")).not.toContain("summary.");
  });

  it("labels every grade on the card in every locale, never as an uppercase code", () => {
    for (const grade of OC_FUEL_GRADES) {
      const summary = mapFuelStationToResult(
        makeStation({ products: [product({ grade, price: eur(1.5) })] }),
      ).summary;
      for (const locale of ["en", "de"]) {
        const shown = text(summary, locale);
        const label = (locale === "en" ? en : de).summary.grade[
          grade as keyof typeof en.summary.grade
        ];
        expect(label, `${grade} ${locale}`).toBeTruthy();
        expect(shown, `${grade} ${locale}`).toBe(
          locale === "en" ? `${label} €1.500` : `${label} 1,500${NB}€`,
        );
      }
    }
    for (const [grade, label] of [
      ["sp100", "SP100"],
      ["b20", "B20"],
      ["b30", "B30"],
    ] as const) {
      const summary = mapFuelStationToResult(
        makeStation({ products: [product({ grade, price: eur(1.899) })] }),
      ).summary;
      expect(text(summary, "en")).toBe(`${label} €1.899`);
      expect(text(summary, "de")).toBe(`${label} 1,899${NB}€`);
    }
    const kerosene = mapFuelStationToResult(
      makeStation({ products: [product({ grade: "kerosene", price: eur(2.1) })] }),
    ).summary;
    expect(text(kerosene, "de")).toBe(`Kerosin 2,100${NB}€`);
    expect(text(kerosene, "en")).toBe("Kerosene €2.100");
    const unknown = mapFuelStationToResult(
      makeStation({ products: [product({ grade: "new_fuel", price: eur(2.1) })] }),
    ).summary;
    expect(text(unknown)).toBe("NEW FUEL €2.100");
  });

  describe("map label", () => {
    const NOW = Date.parse(AT) + 25 * 60_000;
    const label = (station: FuelStation, grade?: string, locale = "en") =>
      text(mapFuelStationToResult(station, { grade, now: NOW }).labelSummary, locale);

    it("shows only the comparison grade's price, with its age, in every locale", () => {
      expect(label(makeStation())).toBe("D €1.559 (25 min)");
      expect(label(makeStation(), "e10")).toBe("E10 €1.639 (25 min)");
      expect(label(makeStation(), "e10", "de")).toBe(`E10 1,639${NB}€ (25 Min.)`);
    });

    it("compares diesel when no grade is asked for, as the list's price sort does", () => {
      expect(comparisonGrade([])).toBe("diesel");
      expect(comparisonGrade(["e10", "e5"])).toBe("e10");
      expect(text(mapFuelStationToResult(makeStation()).labelSummary)).toMatch(/^D €1\.559 \(/);
    });

    it("shows the price the list sorts by: the cheapest self-service car price per litre", () => {
      const station = makeStation({
        products: [
          product({
            key: "d:served",
            grade: "diesel",
            service: "served",
            price: eur(1.399),
            priceAt: AT,
          }),
          product({
            key: "d:hgv",
            grade: "diesel",
            vehicleScope: "hgv",
            price: eur(1.299),
            priceAt: AT,
          }),
          product({
            key: "d:self",
            grade: "diesel",
            service: "self",
            price: eur(1.599),
            priceAt: AT,
          }),
          product({ key: "d", grade: "diesel", price: eur(1.649), priceAt: AT }),
        ],
      });
      const result = mapFuelStationToResult(station, { now: NOW });
      expect(result.sortValues?.diesel).toBe(1.599);
      expect(text(result.labelSummary)).toBe("D €1.599 (25 min)");
    });

    it("says the grade's price is missing rather than showing another grade's", () => {
      const noE10 = makeStation({
        products: [
          product({ grade: "diesel", price: eur(1.559), priceAt: AT }),
          product({ grade: "e10", available: "unknown" }),
        ],
      });
      expect(label(noE10, "e10")).toBe("E10 –");
      const servedOnly = makeStation({
        products: [product({ grade: "diesel", service: "served", price: eur(1.699) })],
      });
      expect(label(servedOnly)).toBe("D –");
      expect(label(makeStation({ products: [] }))).toBe("D –");
    });

    it("counts the age in minutes, then hours, then days", () => {
      const at = (minutesAgo: number) =>
        makeStation({
          products: [
            product({
              grade: "diesel",
              price: eur(1.559),
              priceAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
            }),
          ],
        });
      expect(label(at(0))).toBe("D €1.559 (1 min)");
      expect(label(at(59))).toBe("D €1.559 (59 min)");
      expect(label(at(60))).toBe("D €1.559 (1 h)");
      expect(label(at(47 * 60 + 59))).toBe("D €1.559 (47 h)");
      expect(label(at(48 * 60))).toBe("D €1.559 (2 d)");
      expect(label(at(48 * 60), undefined, "de")).toBe(`D 1,559${NB}€ (2 Tg.)`);
    });

    it("leaves the age out when the price carries no report time", () => {
      const station = makeStation({ products: [product({ grade: "diesel", price: eur(1.559) })] });
      expect(label(station)).toBe("D €1.559");
    });
  });

  it("has no sort values, summary or time without a priced product", () => {
    const result = mapFuelStationToResult(
      makeStation({ products: [product({ grade: "diesel", available: "unknown" })] }),
    );
    expect(result.sortValues).toBeUndefined();
    expect(result.summary).toBeUndefined();
    expect(result.observedAt).toBeUndefined();
    expect(result.currency).toBeUndefined();
  });

  it("takes the first source as the result's source", () => {
    const result = mapFuelStationToResult(makeStation({ sources: ["fr-roulez-eco", "osm"] }));
    expect(result.source).toBe("fr-roulez-eco");
    expect(result.sources).toEqual(["fr-roulez-eco", "osm"]);
  });

  it("reads open or closed from the opening hours", () => {
    expect(mapFuelStationToResult(makeStation({ openingHours: "24/7" })).variant).toBe("open");
    expect(mapFuelStationToResult(makeStation({ openingHours: "off" })).variant).toBe("closed");
    expect(mapFuelStationToResult(makeStation()).variant).toBe("unknown");
    expect(mapFuelStationToResult(makeStation({ openingHours: "nonsense" })).variant).toBe(
      "unknown",
    );
  });

  it("leaves branding unset for a brand the catalog does not hold", () => {
    expect(mapFuelStationToResult(makeStation({ brand: "Zzyzx Fuel" })).branding).toBeUndefined();
  });

  it("brands a station by its brand's Wikidata item before its name", () => {
    const byItem = makeStation({ brand: "Zzyzx Fuel", brandWikidata: "Q565734" });
    expect(mapFuelStationToResult(byItem).branding?.name).toBe("Aral AG");
    // An item the catalog does not hold falls back to the name.
    const unknownItem = makeStation({ brand: "Aral", country: "DE", brandWikidata: "Q1" });
    expect(mapFuelStationToResult(unknownItem).branding?.name).toBe("Aral AG");
  });

  it("drops credit links that are not http(s)", () => {
    const station = makeStation({
      attributions: [
        {
          sourceId: "de-tankerkoenig-fuel",
          name: "Tankerkönig",
          url: "javascript:alert(1)",
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "Fuel prices",
                license: { kind: "spdx", expression: "CC-BY-4.0", url: "data:text/html,x" },
              },
            ],
          },
        },
      ],
    });
    const emitted = JSON.stringify([
      mapFuelStationToResult(station),
      mapFuelStationToDetail(station),
    ]);

    expect(emitted).not.toMatch(/javascript:|data:/);
  });
});

describe("mapFuelStationToDetail", () => {
  it("emits tokens for the title, columns and every row label", () => {
    const detail = mapFuelStationToDetail(makeStation());
    const table = detail.sections.find((s) => s.sectionIcon === "fuel");
    expect(table?.title).toEqual({ $t: "section.fuelPrices" });
    expect(table?.columns).toEqual([{ $t: "column.fuelType" }, { $t: "column.price" }]);
    for (const [label] of table?.rows ?? []) expect(isI18nToken(label)).toBe(true);
  });

  it("names the service and the unit of a product", () => {
    const detail = mapFuelStationToDetail(
      makeStation({
        products: [
          product({
            key: "diesel:served",
            grade: "diesel",
            service: "served",
            price: eur(1.799),
            priceAt: AT,
          }),
          product({ key: "diesel:self", grade: "diesel", service: "self" }),
          product({ grade: "cng", per: "kg", price: eur(1.199) }),
          product({ grade: "lng", per: "m3", price: eur(2.5) }),
        ],
      }),
    );
    const rows = nth(detail.sections, 0).rows ?? [];
    expect(rows.map((row) => [row[0], row[2]])).toEqual([
      [
        { $t: "fuel.diesel" },
        { $t: "product.servicePriceAt", values: { service: "served", at: Date.parse(AT) } },
      ],
      [{ $t: "fuel.diesel" }, { $t: "product.service", values: { service: "self" } }],
      [{ $t: "fuel.cng" }, ""],
      [{ $t: "fuel.lng" }, ""],
    ]);
    expect(rows.map((row) => text(row[1]))).toEqual([
      "€1.799/L",
      "No price reported",
      "€1.199/kg",
      "€2.500/m³",
    ]);
    expect(text(rows[0]?.[1], "de")).toBe(`1,799${NB}€/L`);
  });

  it("quotes a fuel price to tenths of a cent in every locale", () => {
    const cell = (amount: number, locale: string) =>
      text(
        mapFuelStationToDetail(
          makeStation({ products: [product({ grade: "e5", price: eur(amount) })] }),
        ).sections[0]?.rows?.[0]?.[1],
        locale,
      );
    expect(cell(1.79, "en")).toBe("€1.790/L");
    expect(cell(1.79, "de")).toBe(`1,790${NB}€/L`);
    expect(cell(1.799, "en")).toBe("€1.799/L");
    expect(cell(1.799, "de")).toBe(`1,799${NB}€/L`);
  });

  it("labels lorry diesel apart and keeps it out of the price sort", () => {
    const station = makeStation({
      products: [
        product({ grade: "diesel", price: eur(1.659), priceAt: AT }),
        product({ key: "diesel:hgv", grade: "diesel", vehicleScope: "hgv", price: eur(1.459) }),
      ],
    });

    expect(mapFuelStationToResult(station).sortValues).toEqual({ diesel: 1.659 });
    const rows = nth(mapFuelStationToDetail(station).sections, 0).rows ?? [];
    expect(rows.map(([label]) => label)).toEqual([
      { $t: "fuel.diesel" },
      { $t: "fuelHgv", values: { grade: { $t: "fuel.diesel" } } },
    ]);
    const labels = rows.map(([label]) => label);
    expect(text(nth(labels, 1), "en")).toBe("Diesel (HGV)");
    expect(text(nth(labels, 1), "de")).toBe("Diesel (Lkw)");
  });

  it("names every grade of the vocabulary in the price table, and an unknown one by its code", () => {
    for (const grade of OC_FUEL_GRADES) {
      const [label] =
        nth(mapFuelStationToDetail(makeStation({ products: [product({ grade })] })).sections, 0)
          .rows?.[0] ?? [];
      for (const locale of ["en", "de"]) {
        const shown = text(label, locale);
        expect(shown, `${grade} ${locale}`).toBe(
          ((locale === "en" ? en : de).fuel as Record<string, string>)[grade],
        );
        expect(shown, `${grade} ${locale}`).not.toContain("fuel.");
      }
    }
    const { sections } = mapFuelStationToDetail(
      makeStation({
        products: [
          product({ grade: "new_fuel" }),
          product({ key: "new_fuel:hgv", grade: "new_fuel", vehicleScope: "hgv" }),
        ],
      }),
    );
    const rows = nth(sections, 0).rows ?? [];
    const labels = rows.map(([label]) => label);
    expect(text(nth(labels, 0), "de")).toBe("NEW FUEL");
    expect(text(nth(labels, 1), "en")).toBe("NEW FUEL (HGV)");
  });

  it("lists payment, lorry access and amenities in the reader's language", () => {
    const detail = mapFuelStationToDetail(
      makeStation({
        payment: ["cash", "card", "app"],
        truckSuitable: true,
        amenities: ["shop", "compressed_air", "car_wash", "fuel_additives", "drone_port"],
      }),
    );
    const services = detail.sections.find((s) => text(s.title) === "Services");
    const rows = (locale: string) =>
      services?.rows?.map(([label, value]) => [
        text(label, locale),
        Array.isArray(value) ? value.map((v) => text(v, locale)).join(", ") : text(value, locale),
      ]);
    expect(rows("en")).toEqual([
      ["Payment", "Cash, Payment card, App"],
      ["Suitable for HGVs", "Yes"],
      ["Amenities", "Shop, Air pump, Car wash, Fuel additives, Drone port"],
    ]);
    expect(rows("de")).toEqual([
      ["Bezahlung", "Bargeld, Zahlungskarte, App"],
      ["Für Lkw geeignet", "Ja"],
      ["Ausstattung", "Shop, Luftdruckstation, Autowäsche, Kraftstoffzusätze, Drone port"],
    ]);
    expect(text(services?.title, "de")).toBe("Service");

    const noLorries = mapFuelStationToDetail(makeStation({ truckSuitable: false }));
    expect(noLorries.sections.at(-1)?.rows).toEqual([
      [{ $t: "row.truckSuitable" }, { $t: "shared.value.no" }],
    ]);
    expect(mapFuelStationToDetail(makeStation()).sections).toHaveLength(1);
  });

  it("has no price table for a station without products", () => {
    expect(mapFuelStationToDetail(makeStation({ products: [] })).sections).toEqual([]);
  });

  it("carries the brand as identity and operator", () => {
    const detail = mapFuelStationToDetail(makeStation({ brand: "Aral", country: "DE" }));
    expect(detail.identity).toEqual({ brand: "Aral", operator: "Aral" });
    expect(detail.operator).toEqual({ name: "Aral" });
    expect(detail.branding?.logoUrl).toBeUndefined();
  });
});

describe("fuel strings", () => {
  it("format each product caption with its own time", () => {
    const resolve = (t: { $t: string; values?: Record<string, string | number> }) =>
      resolveToken(t, { locale: "en", fallbackLocale: "en", shared: {}, integration: { en } });
    const at = Date.parse("2026-10-01T08:00:00Z");
    expect(resolve({ $t: "product.priceAt", values: { at } })).toMatch(/^Updated \S.*\d/);
    expect(resolve({ $t: "product.servicePriceAt", values: { service: "self", at } })).toMatch(
      /^Self-service, updated \S.*\d/,
    );
    expect(resolve({ $t: "product.service", values: { service: "served" } })).toBe("Served");
  });
});

it("captures complete canonical receipts before mapping results and details", () => {
  const receipt = {
    sourceId: "exact-feed",
    name: "Publisher",
    url: "https://example.com",
    licensing: {
      version: 1,
      bindings: [
        { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
      ],
    } as const,
    attributionText: "Required upstream notice",
    publisher: { name: "Original publisher", url: "https://publisher.example" },
  };
  const record = makeStation({ attributions: [receipt] });
  const result = mapFuelStationToResult(record);
  const detail = mapFuelStationToDetail(record);
  receipt.attributionText = "changed later";
  expect(result.contributors).toEqual([
    { ...receipt, attributionText: "Required upstream notice" },
  ]);
  expect(detail.contributors).toEqual(result.contributors);
});

describe("mapFuelStationToResult fused-pricing edge-case parity", () => {
  it("picks oldest priceAt across products and preserves first equal-price tie breaker", () => {
    const t1 = "2026-10-01T07:10:00Z";
    const t2 = "2026-10-01T06:30:00+02:00"; // 04:30:00Z, strictly oldest
    const t3 = "2026-10-01T07:55:00Z";
    const now = Date.parse("2026-10-01T08:00:00Z");

    const station = makeStation({
      products: [
        product({ key: "d1", grade: "diesel", price: eur(1.599), priceAt: t3 }),
        product({ key: "d2", grade: "diesel", price: eur(1.599), priceAt: t1 }),
        product({
          key: "d:served",
          grade: "diesel",
          service: "served",
          price: eur(1.399),
          priceAt: t2,
        }),
        product({
          key: "d:hgv",
          grade: "diesel",
          vehicleScope: "hgv",
          price: eur(1.299),
          priceAt: t3,
        }),
        product({
          key: "e5:chf",
          grade: "e5",
          price: { amount: 1.4, currency: "CHF" },
          priceAt: t1,
        }),
        product({ key: "adblue:hgv", grade: "adblue", vehicleScope: "hgv", price: eur(0.899) }),
      ],
    });

    const result = mapFuelStationToResult(station, { grade: "diesel", now });
    expect(result.observedAt).toBe("2026-10-01T04:30:00.000Z");
    expect(result.sortValues).toEqual({ diesel: 1.599 });
    // First cheapest comparable diesel product (d1 at t3 = 5 min ago) wins tie-break.
    expect(text(result.labelSummary)).toBe("D €1.599 (5 min)");
    expect(text(result.summary)).toBe("D €1.599, AdBlue €0.899 (HGV)");
  });
});
