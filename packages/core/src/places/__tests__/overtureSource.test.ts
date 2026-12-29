import type { Attribution } from "@openmapx/mobility-core/attribution";
import { describe, expect, it } from "vitest";
import {
  assertSupportedOvertureContributors,
  normalizeOvertureProvenance,
  overtureDatasetSourceId,
} from "../overtureSource";

describe("Overture source provenance", () => {
  it.each(["constructor", "Constructor", "con-structor"])(
    "rejects inherited object members as contributor datasets: %s",
    (dataset) => {
      expect(() => overtureDatasetSourceId(dataset)).toThrow(/Unsupported Overture/);
      expect(() => assertSupportedOvertureContributors(["Meta", dataset])).toThrow(
        /unsupported contributor dataset/,
      );
      expect(() => normalizeOvertureProvenance([{ dataset }])).toThrow(/Unsupported Overture/);
    },
  );

  it("maps current dataset names to attribution ids", () => {
    expect(overtureDatasetSourceId("Foursquare")).toBe("foursquare");
    expect(overtureDatasetSourceId("meta")).toBe("meta-places");
    expect(overtureDatasetSourceId("AllThePlaces")).toBe("alltheplaces");
    expect(overtureDatasetSourceId("Overture")).toBe("overture");
    expect(() => overtureDatasetSourceId("A future contributor")).toThrow(
      /Add its required attribution/,
    );
  });

  it("rejects release activation when any contributor is unsupported", () => {
    expect(() =>
      assertSupportedOvertureContributors(["Meta", "Foursquare", "A future contributor"]),
    ).toThrow(/unsupported contributor dataset\(s\): A future contributor/);
    expect(() =>
      assertSupportedOvertureContributors([
        "Meta",
        "Microsoft",
        "Overture",
        "PinMeTo",
        "Krick",
        "RenderSEO",
        "DAC",
        "BrightQuery",
        "Foursquare",
        "AllThePlaces",
      ]),
    ).not.toThrow();
  });

  it("keeps property-level record lineage and the release", () => {
    expect(
      normalizeOvertureProvenance(
        [
          {
            property: "/phones/0",
            dataset: "Foursquare",
            record_id: "fsq-1",
            update_time: "2026-03-18T00:00:00Z",
            license: "Apache-2.0",
          },
        ],
        "2026-07-22.0",
      ),
    ).toEqual([
      {
        sourceId: "overture",
        dataset: "Overture Maps",
        release: "2026-07-22.0",
      },
      {
        sourceId: "foursquare",
        dataset: "Foursquare",
        property: "/phones/0",
        recordId: "fsq-1",
        updatedAt: "2026-03-18T00:00:00Z",
        license: "Apache-2.0",
        release: "2026-07-22.0",
      },
    ]);
  });
});

it("selects the most specific Overture property supplier without unrelated root notices", async () => {
  const { overturePropertyContributors } = await import("../overtureSource");
  const receipt = (sourceId: string) => ({ sourceId, name: sourceId });
  const sources = [
    { property: "", dataset: "Meta" },
    { property: "/names", dataset: "Microsoft" },
    { property: "/names/common/de", dataset: "Foursquare" },
    { property: "/phones/0", dataset: "BrightQuery" },
  ];
  const catalogue = [
    "overture",
    "meta-places",
    "microsoft-places",
    "foursquare",
    "brightquery",
  ].map(receipt);
  expect(overturePropertyContributors(sources, catalogue, ["/geometry"])).toEqual([
    receipt("overture"),
    receipt("meta-places"),
  ]);
  expect(overturePropertyContributors(sources, catalogue, ["/names/common/de"])).toEqual([
    receipt("overture"),
    receipt("foursquare"),
  ]);
  expect(overturePropertyContributors(sources, catalogue, ["/names/primary"])).toEqual([
    receipt("overture"),
    receipt("microsoft-places"),
  ]);
  expect(
    overturePropertyContributors(sources, catalogue, ["/names/common/de", "/phones/0"]),
  ).toEqual([receipt("overture"), receipt("foursquare"), receipt("brightquery")]);
  expect(overturePropertyContributors(sources, catalogue, [])).toEqual([]);
  expect(
    overturePropertyContributors([{ property: "/names", dataset: "Meta" }], catalogue, [
      "/geometry",
    ]),
  ).toEqual([receipt("overture")]);
});

describe("Overture string, contact, and address sanitization", () => {
  it("strips control characters and bidi marks while preserving original array pointers", async () => {
    const {
      cleanOvertureString,
      selectFirstOvertureString,
      selectOvertureAddress,
      selectOvertureName,
      selectOvertureStrings,
    } = await import("../overtureSource");

    expect(cleanOvertureString("  \u200E+34 951 51 92 20\u200F ")).toBe("+34 951 51 92 20");
    expect(cleanOvertureString("\bCafe\r\n\tBerlin\u2028Mitte\u061C\u0085")).toBe(
      "Cafe Berlin Mitte",
    );
    expect(cleanOvertureString(" \t\u200E\u061C\u2028 ")).toBeUndefined();
    expect(selectOvertureName(null, "\u200E\u0085")).toEqual({
      name: "",
      variants: undefined,
      property: "/names/primary",
    });

    expect(selectFirstOvertureString(["", "   ", "\u200E+34 951 51 92 20"], "/phones")).toEqual({
      value: "+34 951 51 92 20",
      pointer: "/phones/2",
    });
    expect(selectFirstOvertureString(["", "  "], "/emails")).toBeUndefined();

    expect(
      selectOvertureStrings(
        ["", " https://www.facebook.com/a ", "  ", "https://x.com/b"],
        "/socials",
      ),
    ).toEqual({
      values: ["https://www.facebook.com/a", "https://x.com/b"],
      pointers: ["/socials/1", "/socials/3"],
    });
    expect(selectOvertureStrings(["", "  "], "/socials")).toBeUndefined();

    expect(
      selectOvertureName(
        { primary: "\bPrimary", common: { de: "  ", en: "\u200EEnglish Name" } },
        "Fallback",
        "en-US",
      ),
    ).toEqual({
      name: "English Name",
      variants: { en: "English Name" },
      property: "/names/common/en",
    });

    expect(
      selectOvertureAddress([{ freeform: " ", locality: "", postcode: null, country: "  " }]),
    ).toEqual({ address: undefined, city: undefined, countryCode: undefined, pointers: {} });

    expect(
      selectOvertureAddress([
        {
          freeform: " Friedrichstraße 1, 10117 Berlin ",
          locality: "Berlin",
          postcode: "10117",
          country: " DE ",
        },
      ]),
    ).toEqual({
      address: "Friedrichstraße 1, 10117 Berlin",
      city: "Berlin",
      countryCode: "de",
      pointers: {
        address: ["/addresses/0/freeform"],
        city: ["/addresses/0/locality"],
        countryCode: ["/addresses/0/country"],
      },
    });
  });

  it("matches reference cleaning behavior across ASCII, Unicode whitespace, controls, bidi, and surrogates", async () => {
    const { cleanOvertureString } = await import("../overtureSource");

    const referenceClean = (value: string | null | undefined): string | undefined => {
      if (typeof value !== "string") return undefined;
      let cleaned = "";
      for (const ch of value) {
        const cp = ch.codePointAt(0);
        if (cp === undefined) continue;
        if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029) {
          cleaned += " ";
          continue;
        }
        if (
          cp <= 0x1f ||
          (cp >= 0x7f && cp <= 0x9f) ||
          cp === 0x061c ||
          cp === 0x200e ||
          cp === 0x200f ||
          (cp >= 0x202a && cp <= 0x202e) ||
          (cp >= 0x2066 && cp <= 0x2069)
        ) {
          continue;
        }
        cleaned += ch;
      }
      const normalized = cleaned.replace(/\s+/g, " ").trim();
      return normalized.length > 0 ? normalized : undefined;
    };

    const samples: Array<string | null | undefined> = [
      null,
      undefined,
      "",
      " ",
      "   ",
      "Berlin",
      "Cafe Berlin",
      "  Cafe  Berlin  ",
      "Cafe  Berlin",
      "a\tb\nc\rd",
      "a\vb",
      "a\fb",
      "a\v b",
      "a \v b",
      "a\u0085b",
      "a\u00a0b",
      "a\u1680\u2000\u200a\u202f\u205f\u3000\ufeffb",
      "a\u2028b\u2029c",
      "a\u061cb\u200ec\u200fd",
      "a\u202ab\u202ec\u2066d\u2069e",
      "a \u200e b",
      "ä b\u200ec",
      "ä  \u200e",
      "ä b\u200e ",
      "Friedrichstraße 1, 10117 Berlin",
      "🍔\u200e🍕",
      "  🍔  \u202a🍕\u202c  ",
      " \u0000\u001f\u007f\u009f\u200e\u2069 ",
    ];

    for (const sample of samples) {
      expect(cleanOvertureString(sample), JSON.stringify(sample)).toBe(referenceClean(sample));
    }

    // Check critical BMP code point ranges exhaustively against reference behavior.
    const ranges: Array<[number, number]> = [
      [0x0000, 0x00ff],
      [0x0610, 0x0625],
      [0x1678, 0x1688],
      [0x1ff8, 0x2070],
      [0x2ff8, 0x3008],
      [0xfef8, 0xffff],
    ];
    for (const [start, end] of ranges) {
      for (let cp = start; cp <= end; cp++) {
        const ch = String.fromCharCode(cp);
        expect(cleanOvertureString(ch)).toBe(referenceClean(ch));
        expect(cleanOvertureString(`a${ch}b`)).toBe(referenceClean(`a${ch}b`));
        expect(cleanOvertureString(`a ${ch} b`)).toBe(referenceClean(`a ${ch} b`));
      }
    }
  });
});

describe("captureOvertureFieldContributors parity edge cases", () => {
  const receipt = (sourceId: string) => ({ sourceId, name: sourceId });

  function withInheritedCacheEntry<T>(run: () => T): T {
    const previous = Object.getOwnPropertyDescriptor(Array.prototype, 0);
    const length = Array.prototype.length;
    try {
      Object.defineProperty(Array.prototype, 0, {
        configurable: true,
        writable: true,
        value: "overture",
      });
      return run();
    } finally {
      if (previous) Object.defineProperty(Array.prototype, 0, previous);
      else Reflect.deleteProperty(Array.prototype, 0);
      Array.prototype.length = length;
    }
  }

  it.each(["array", "iterable", "capture"])(
    "rejects unknown datasets despite inherited cache entries for %s",
    async (mode) => {
      const { captureOvertureFieldContributors, overturePropertyContributors } = await import(
        "../overtureSource"
      );
      const sources = [{ property: "", dataset: "Unknown supplier" }];
      const catalogue = [receipt("overture")];
      expect(() =>
        withInheritedCacheEntry(() => {
          if (mode === "capture")
            return captureOvertureFieldContributors({}, sources, catalogue, { name: ["/names"] });
          return overturePropertyContributors(
            sources,
            catalogue,
            mode === "array" ? ["/names"] : new Set(["/names"]),
          );
        }),
      ).toThrow(/Unsupported Overture/);
    },
  );

  it("ignores inherited cache entries when validating a partially invalid catalogue", async () => {
    const { captureOvertureFieldContributors } = await import("../overtureSource");
    const catalogue = [receipt("overture"), { sourceId: "unused", name: "" }];
    const captured = withInheritedCacheEntry(() =>
      captureOvertureFieldContributors({}, [], catalogue, { name: ["/names"] }),
    );
    expect(captured.contributors).toEqual([receipt("overture")]);
  });

  it("preserves catalogue order per field, field-entry order for top-level union, and non-aliased arrays", async () => {
    const { captureOvertureFieldContributors } = await import("../overtureSource");
    const catalogue = ["overture", "meta-places", "microsoft-places", "foursquare"].map(receipt);
    const sources = [
      { property: "", dataset: "Meta" },
      { property: "/phones/0", dataset: "Foursquare" },
    ];

    const captured = captureOvertureFieldContributors({ id: "place-1" }, sources, catalogue, {
      phone: ["/phones/0"],
      name: ["/names/primary"],
      city: ["/addresses/0/locality"],
      empty: [],
    });

    expect(captured.fieldContributors.phone).toEqual([receipt("overture"), receipt("foursquare")]);
    expect(captured.fieldContributors.name).toEqual([receipt("overture"), receipt("meta-places")]);
    expect(captured.fieldContributors.city).toEqual([receipt("overture"), receipt("meta-places")]);
    expect(captured.fieldContributors.empty).toEqual([]);
    // Top-level contributors follow Object.values(fieldContributors) order: foursquare before meta-places.
    expect(captured.contributors).toEqual([
      receipt("overture"),
      receipt("foursquare"),
      receipt("meta-places"),
    ]);

    // Each field receives its own fresh array (no aliasing across fields).
    expect(captured.fieldContributors.name).not.toBe(captured.fieldContributors.city);
    captured.fieldContributors.name?.push(receipt("extra"));
    expect(captured.fieldContributors.city).toEqual([receipt("overture"), receipt("meta-places")]);
  });

  it("lets empty-dataset specific overrides block root sources without throwing on overridden bad datasets", async () => {
    const { captureOvertureFieldContributors, overturePropertyContributors } = await import(
      "../overtureSource"
    );
    const catalogue = ["overture", "meta-places", "microsoft-places"].map(receipt);
    const sources = [
      { property: "", dataset: "UnsupportedRoot" },
      { property: "/names", dataset: "" },
      { property: "/names/primary", dataset: "Microsoft" },
      { property: "/phones", dataset: "   " },
      { property: "/websites", dataset: "UnsupportedUnused" },
    ];

    expect(overturePropertyContributors(sources, catalogue, ["/names/primary"])).toEqual([
      receipt("overture"),
      receipt("microsoft-places"),
    ]);
    // /names/common/en matches /names (empty dataset), which blocks UnsupportedRoot at "".
    expect(overturePropertyContributors(sources, catalogue, ["/names/common/en"])).toEqual([
      receipt("overture"),
    ]);
    // /phones/0 matches /phones (whitespace dataset), which blocks UnsupportedRoot at "".
    expect(overturePropertyContributors(sources, catalogue, ["/phones/0"])).toEqual([
      receipt("overture"),
    ]);
    // /geometry falls through to "" -> UnsupportedRoot wins and throws.
    expect(() => overturePropertyContributors(sources, catalogue, ["/geometry"])).toThrow(
      /Unsupported Overture Places contributor "UnsupportedRoot"/,
    );

    const captured = captureOvertureFieldContributors({ id: "place-2" }, sources, catalogue, {
      name: ["/names/primary"],
      altName: ["/names/common/en"],
      phone: ["/phones/0"],
    });
    expect(captured.fieldContributors.name).toEqual([
      receipt("overture"),
      receipt("microsoft-places"),
    ]);
    expect(captured.fieldContributors.altName).toEqual([receipt("overture")]);
    expect(captured.fieldContributors.phone).toEqual([receipt("overture")]);
    expect(captured.contributors).toEqual([receipt("overture"), receipt("microsoft-places")]);
  });

  it("does not let an invalid unused catalogue entry break valid fields while failing closed on invalid matched entries", async () => {
    const { captureOvertureFieldContributors } = await import("../overtureSource");
    const catalogueWithUnusedBad = [
      receipt("overture"),
      receipt("meta-places"),
      { sourceId: "unused-bad", name: "" },
    ];
    const sources = [{ property: "", dataset: "Meta" }];

    const ok = captureOvertureFieldContributors(
      { id: "place-3" },
      sources,
      catalogueWithUnusedBad,
      { name: ["/names/primary"], city: ["/addresses/0/locality"] },
    );
    expect(ok.fieldContributors.name).toEqual([receipt("overture"), receipt("meta-places")]);
    expect(ok.fieldContributors.city).toEqual([receipt("overture"), receipt("meta-places")]);
    expect(ok.contributors).toEqual([receipt("overture"), receipt("meta-places")]);

    const catalogueWithMatchedBad = [
      receipt("overture"),
      { sourceId: "meta-places", name: "" },
      receipt("foursquare"),
    ];
    const mixed = captureOvertureFieldContributors(
      { id: "place-4" },
      [
        { property: "", dataset: "Meta" },
        { property: "/phones/0", dataset: "Foursquare" },
      ],
      catalogueWithMatchedBad,
      { name: ["/names/primary"], phone: ["/phones/0"] },
    );
    expect(mixed.fieldContributors.name).toEqual([]);
    expect(mixed.fieldContributors.phone).toEqual([receipt("overture"), receipt("foursquare")]);
    expect(mixed.contributors).toEqual([receipt("overture"), receipt("foursquare")]);
  });

  it("handles duplicate catalogue notices and multiple winners at equal specificity", async () => {
    const { captureOvertureFieldContributors } = await import("../overtureSource");
    const notice1 = { sourceId: "meta-places", name: "Meta", attributionText: "Notice 1" };
    const notice2 = { sourceId: "meta-places", name: "Meta", attributionText: "Notice 2" };
    const catalogue = [
      receipt("overture"),
      { ...receipt("overture"), retrievedAt: "2026-12-27" },
      notice1,
      notice2,
      receipt("foursquare"),
      receipt("alltheplaces"),
      receipt("brightquery"),
    ];
    const sources = [
      { property: "/names", dataset: "Meta" },
      { property: "/names", dataset: "Foursquare" },
      { property: "/names", dataset: "All The Places" },
      { property: "/names", dataset: "BrightQuery" },
    ];
    const captured = captureOvertureFieldContributors({ id: "place-5" }, sources, catalogue, {
      name: ["/names/primary"],
    });
    expect(captured.fieldContributors.name).toEqual([
      receipt("overture"),
      notice1,
      notice2,
      receipt("foursquare"),
      receipt("alltheplaces"),
      receipt("brightquery"),
    ]);
    expect(captured.contributors).toEqual(captured.fieldContributors.name);
  });

  it("ignores malformed catalogue entries without sourceId when id2 is unset", async () => {
    const { captureOvertureFieldContributors, overturePropertyContributors } = await import(
      "../overtureSource"
    );
    const malformedCatalogue = [
      receipt("overture"),
      receipt("meta-places"),
      { name: "broken" } as unknown as Attribution,
    ];
    const sources = [{ property: "", dataset: "Meta" }];

    expect(overturePropertyContributors(sources, malformedCatalogue, ["/names/primary"])).toEqual([
      receipt("overture"),
      receipt("meta-places"),
    ]);

    const captured = captureOvertureFieldContributors(
      { id: "place-6" },
      sources,
      malformedCatalogue,
      { name: ["/names/primary"] },
    );
    expect(captured.fieldContributors.name).toEqual([receipt("overture"), receipt("meta-places")]);
    expect(captured.contributors).toEqual([receipt("overture"), receipt("meta-places")]);
  });
});

it("keeps the first invalid catalogue entry rejected for every matching field", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  const overture = { sourceId: "overture", name: "Overture" };
  const meta = { sourceId: "meta-places", name: "Meta" };
  const catalogue = [overture, meta];
  let reads = 0;
  Object.defineProperty(catalogue, 1, {
    get: () => (++reads === 1 ? { ...meta, name: "" } : meta),
  });
  const result = captureOvertureFieldContributors(
    {},
    [{ property: "/names", dataset: "Meta" }],
    catalogue,
    { name: ["/names/primary"], alias: ["/names/common/de"], phone: ["/phones/0"] },
  );
  expect(result.fieldContributors).toEqual({ name: [], alias: [], phone: [overture] });
  expect(result.contributors).toEqual([overture]);
  expect(reads).toBe(1);
});

it("credits the pointers yielded by a custom array iterator", async () => {
  const { overturePropertyContributors } = await import("../overtureSource");
  const overture = { sourceId: "overture", name: "Overture" };
  const meta = { sourceId: "meta-places", name: "Meta" };
  const pointers = ["/phones"];
  pointers[Symbol.iterator] = () => ["/names/primary"].values();
  expect(
    overturePropertyContributors(
      [{ property: "/names", dataset: "Meta" }],
      [overture, meta],
      pointers,
    ),
  ).toEqual([overture, meta]);
});

it("does not re-read an invalid supplier name during catalogue validation", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  let reads = 0;
  const entry = {
    sourceId: "overture",
    get name() {
      return ++reads === 1 ? "" : "Overture";
    },
  };
  const result = captureOvertureFieldContributors({}, [], [entry], { name: ["/names"] });
  expect(result.fieldContributors.name).toEqual([]);
  expect(reads).toBe(1);
});

it("rejects a matched invalid supplier using its first source ID", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  let reads = 0;
  const entry = {
    get sourceId() {
      return ++reads === 1 ? "meta-places" : "unused";
    },
    name: "",
  };
  const result = captureOvertureFieldContributors(
    {},
    [{ property: "", dataset: "Meta" }],
    [{ sourceId: "overture", name: "Overture" }, entry],
    { name: ["/names"] },
  );
  expect(result.fieldContributors.name).toEqual([]);
  expect(result.contributors).toEqual([]);
  expect(reads).toBe(1);
});

it("keeps non-enumerable aliases invalid when capturing an inherited supplier ID", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  let reads = 0;
  class Supplier {
    get sourceId() {
      return ++reads === 1 ? "overture" : "unused";
    }
    name = "Overture";
  }
  const entry = Object.defineProperty(new Supplier(), "license", { value: "invalid alias" });
  const result = captureOvertureFieldContributors({}, [], [entry], { name: ["/names"] });
  expect(result.fieldContributors.name).toEqual([]);
  expect(reads).toBe(1);
});

it("validates the first supplier ID without changing the receiver of other getters", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  let reads = 0;
  class Supplier {
    #label = "Overture";
    get sourceId() {
      return ++reads === 1 ? "overture" : "unused";
    }
    get name() {
      return this.#label;
    }
  }
  const result = captureOvertureFieldContributors({}, [], [new Supplier()], { name: ["/names"] });
  expect(result.fieldContributors.name).toEqual([{ sourceId: "overture", name: "Overture" }]);
  expect(reads).toBe(1);
});

it("keeps the ID returned by a getter that replaces itself with a locked property", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  let reads = 0;
  const entry = {
    get sourceId() {
      reads++;
      Object.defineProperty(this, "sourceId", {
        value: "unused",
        configurable: false,
        writable: false,
      });
      return "meta-places";
    },
    name: "Meta",
  };
  const result = captureOvertureFieldContributors(
    {},
    [{ property: "", dataset: "Meta" }],
    [entry],
    { name: ["/names"], phone: ["/phones"] },
  );
  const meta = { sourceId: "meta-places", name: "Meta" };
  expect(result.fieldContributors).toEqual({ name: [meta], phone: [meta] });
  expect(result.contributors).toEqual([meta]);
  expect(reads).toBe(1);
});

it("rejects a matching function even when it supplies an ID and a name", async () => {
  const { captureOvertureFieldContributors } = await import("../overtureSource");
  const entry = Object.assign(function Meta() {}, { sourceId: "meta-places" });
  const result = captureOvertureFieldContributors(
    {},
    [{ property: "", dataset: "Meta" }],
    [{ sourceId: "overture", name: "Overture" }, entry],
    { name: ["/names"] },
  );
  expect(result.fieldContributors.name).toEqual([]);
});
