import { describe, expect, it } from "vitest";
import type { Attribution } from "./attribution";
import {
  captureResultContributors,
  contributorKey,
  contributorsForField,
  contributorsForFields,
  contributorsForNestedRecordFields,
  contributorsForRecordFields,
  contributorsForRecords,
  parseContributors,
  parseFieldContributors,
  serializeContributors,
  snapshotContributors,
} from "./contributors";

const osmReceipt: Attribution = {
  sourceId: "geors",
  name: "geors and regol (OpenStreetMap)",
  url: "https://github.com/Fanna1119/geors",
  attributionText:
    '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "OpenStreetMap data",
        license: {
          kind: "spdx",
          expression: "ODbL-1.0",
          url: "https://opendatacommons.org/licenses/odbl/1-0/",
        },
      },
    ],
    declarations: [{ text: "ODbL-1.0", url: "https://www.openstreetmap.org/copyright" }],
  },
};

const overpassReceipt: Attribution = {
  sourceId: "overpass",
  name: "OpenStreetMap (Overpass)",
  url: "https://overpass-api.de/",
  attributionText:
    '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "OpenStreetMap (Overpass) material",
        license: {
          kind: "spdx",
          expression: "ODbL-1.0",
          url: "https://opendatacommons.org/licenses/odbl/1-0/",
        },
      },
    ],
  },
};

const thirdReceipt: Attribution = {
  sourceId: "nominatim",
  name: "Nominatim (operator-controlled)",
  url: "https://nominatim.org/",
  publisher: { name: "OSM Foundation", url: "https://osmfoundation.org/" },
};

const fourthReceipt: Attribution = {
  sourceId: "overpass-kumi",
  name: "Overpass API (Kumi Systems mirror)",
  modified: true,
};

describe("contributor fast paths and caching invariants", () => {
  it("isolates caller mutations on cached parseContributors(string) outputs", () => {
    const serialized = serializeContributors([osmReceipt, overpassReceipt]);
    const first = parseContributors(serialized);
    expect(first).toEqual([osmReceipt, overpassReceipt]);
    // Mutate the returned array on the initial cache-miss call.
    first?.push({ sourceId: "injected", name: "Injected" });

    const second = parseContributors(serialized);
    expect(second).toEqual([osmReceipt, overpassReceipt]);
    expect(second).not.toBe(first);
    // Mutate again on a cache-hit call.
    second?.pop();

    const third = parseContributors(serialized);
    expect(third).toEqual([osmReceipt, overpassReceipt]);
    expect(third).not.toBe(second);
  });

  it("isolates caller mutations and preserves __proto__ safety on cached parseFieldContributors(string)", () => {
    const rawProtoJson = `{"name":[${JSON.stringify(osmReceipt)}],"__proto__":[${JSON.stringify(overpassReceipt)}],"empty":[]}`;
    const first = parseFieldContributors(rawProtoJson);
    expect(first).toBeDefined();
    expect(Object.getPrototypeOf(first)).toBe(Object.prototype);
    expect(Object.keys(first ?? {})).toEqual(["name", "__proto__", "empty"]);
    expect(Object.getOwnPropertyDescriptor(first, "__proto__")?.value).toEqual([overpassReceipt]);

    // Mutate returned object and arrays on cache miss.
    (first as Record<string, Attribution[]>).name?.push(thirdReceipt);
    (first as Record<string, Attribution[]>).extra = [fourthReceipt];

    const second = parseFieldContributors(rawProtoJson);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(Object.getPrototypeOf(second)).toBe(Object.prototype);
    expect(Object.keys(second ?? {})).toEqual(["name", "__proto__", "empty"]);
    expect(second?.name).toEqual([osmReceipt]);
    expect(Object.getOwnPropertyDescriptor(second, "__proto__")?.value).toEqual([overpassReceipt]);
    expect(second?.name).not.toBe(first?.name);

    // Mutate again on cache hit.
    (second as Record<string, Attribution[]>).name?.pop();
    const third = parseFieldContributors(rawProtoJson);
    expect(third?.name).toEqual([osmReceipt]);
  });

  it("enforces fail-closed drop-entire-group semantics on partially invalid arrays", () => {
    const [valid] = snapshotContributors([osmReceipt]);
    if (!valid) throw new Error("expected validated receipt");
    const invalidAlias = {
      sourceId: "bad",
      name: "Bad",
      spdxLicense: "MIT",
    } as unknown as Attribution;
    const invalidEmptyName = { sourceId: "bad", name: "" } as unknown as Attribution;

    expect(parseContributors([valid, invalidAlias])).toBeUndefined();
    expect(parseContributors([valid, invalidEmptyName])).toBeUndefined();
    expect(snapshotContributors([valid, invalidAlias])).toEqual([]);
    expect(snapshotContributors([valid, invalidAlias], [overpassReceipt])).toEqual([
      overpassReceipt,
    ]);
    expect(serializeContributors([valid, invalidAlias])).toBe("[]");
    expect(contributorsForRecords([{ contributors: [valid, invalidEmptyName] }])).toEqual([]);
    expect(
      contributorsForRecordFields(
        { fieldContributors: { name: [valid, invalidAlias], other: [overpassReceipt] } },
        ["name", "other"],
      ),
    ).toEqual([overpassReceipt]);
  });

  it("enforces cache bounds without letting invalid or oversized strings corrupt results", () => {
    // Fill past the 256-entry cap with unique valid strings.
    for (let i = 0; i < 300; i++) {
      const json = JSON.stringify([{ sourceId: `src-${i}`, name: `Source ${i}` }]);
      expect(parseContributors(json)).toEqual([{ sourceId: `src-${i}`, name: `Source ${i}` }]);
      const fieldJson = JSON.stringify({ f: [{ sourceId: `src-${i}`, name: `Source ${i}` }] });
      expect(parseFieldContributors(fieldJson)).toEqual({
        f: [{ sourceId: `src-${i}`, name: `Source ${i}` }],
      });
    }
    // Invalid strings never poison the cache or return stale entries.
    expect(parseContributors("not-valid-json")).toBeUndefined();
    expect(
      parseContributors('[{"sourceId":"x","name":"X","licenseUrl":"https://a.test"}]'),
    ).toBeUndefined();
    expect(parseFieldContributors('{"ok":[],"bad":"nope"}')).toBeUndefined();

    // Oversized strings (> 8192 bytes) still parse accurately without caching.
    const bigNote = "x".repeat(9_000);
    const oversized = JSON.stringify([{ sourceId: "big", name: "Big", notes: bigNote }]);
    expect(oversized.length).toBeGreaterThan(8_192);
    expect(parseContributors(oversized)).toEqual([
      { sourceId: "big", name: "Big", notes: bigNote },
    ]);
    const oversizedField = JSON.stringify({
      body: [{ sourceId: "big", name: "Big", notes: bigNote }],
    });
    expect(parseFieldContributors(oversizedField)).toEqual({
      body: [{ sourceId: "big", name: "Big", notes: bigNote }],
    });
  });

  it("matches JSON.stringify(snapshotContributors(...)) across 0, 1, 2, and 3+ receipts", () => {
    const validatedAll = snapshotContributors([
      osmReceipt,
      overpassReceipt,
      thirdReceipt,
      fourthReceipt,
    ]);
    const [v0, v1, v2, v3] = validatedAll;
    if (!v0 || !v1 || !v2 || !v3) throw new Error("expected 4 validated receipts");
    const v0LaterRetrieved = snapshotContributors([
      { ...osmReceipt, retrievedAt: "2026-12-27" },
    ])[0];
    if (!v0LaterRetrieved) throw new Error("expected duplicate-key receipt");
    expect(contributorKey(v0)).toBe(contributorKey(v0LaterRetrieved));

    const cases: readonly (readonly Attribution[])[] = [
      [],
      [v0],
      [osmReceipt],
      [v0, v0],
      [v0, v0LaterRetrieved],
      [v0, v1],
      [osmReceipt, overpassReceipt],
      [v0, v1, v2],
      [v0, v1, v0, v2, v3, v1],
      [osmReceipt, v1, thirdReceipt, fourthReceipt],
    ];

    for (const input of cases) {
      const snapshot = snapshotContributors(input);
      expect(serializeContributors(input)).toBe(JSON.stringify(snapshot));
      // Snapshot always returns a fresh caller-owned array.
      expect(snapshot).not.toBe(input);
    }
  });

  it("preserves exact parity for contributorsForRecordFields, contributorsForFields, and nested fields", () => {
    const [v0, v1, v2, v3] = snapshotContributors([
      osmReceipt,
      overpassReceipt,
      thirdReceipt,
      fourthReceipt,
    ]);
    if (!v0 || !v1 || !v2 || !v3) throw new Error("expected 4 validated receipts");

    // Empty displayedFields stays empty even when fieldContributors is undefined.
    expect(contributorsForRecordFields({ contributors: [v0, v1] }, [])).toEqual([]);
    expect(contributorsForRecordFields({ contributors: [v0, v1] }, new Set())).toEqual([]);
    expect(contributorsForRecordFields({ contributors: [v0, v1] }, ["name"])).toEqual([v0, v1]);
    expect(
      contributorsForRecordFields({ contributors: [v0, v1] }, new Set(["name", "city"])),
    ).toEqual([v0, v1]);

    const record = {
      contributors: [v0, v1, v2, v3],
      fieldContributors: {
        geometry: [v0],
        name: [v0, v1],
        tags: [v2],
        "tags.hidden": [],
        extra: [v3],
      },
    };
    expect(contributorsForRecordFields(record, [])).toEqual([]);
    expect(contributorsForRecordFields(record, ["geometry"])).toEqual([v0]);
    expect(contributorsForRecordFields(record, ["geometry", "name"])).toEqual([v0, v1]);
    expect(
      contributorsForRecordFields(record, [
        "geometry",
        "name",
        "tags.amenity",
        "tags.hidden",
        "extra",
      ]),
    ).toEqual([v0, v1, v2, v3]);
    expect(
      contributorsForRecordFields(record, new Set(["tags.amenity", "geometry", "missing"])),
    ).toEqual([v2, v0]);

    expect(contributorsForFields(undefined, ["geometry"])).toEqual([]);
    expect(contributorsForFields(record.fieldContributors, [])).toEqual([]);
    expect(contributorsForFields(record.fieldContributors, ["geometry"])).toEqual([v0]);
    expect(contributorsForFields(record.fieldContributors, ["name", "tags", "extra"])).toEqual([
      v0,
      v1,
      v2,
      v3,
    ]);
    expect(contributorsForFields(record.fieldContributors, new Set(["extra", "geometry"]))).toEqual(
      [v3, v0],
    );

    expect(contributorsForField(record, "tags.amenity")).toEqual([v2]);
    expect(contributorsForField(record, "tags.hidden")).toEqual([]);
    expect(contributorsForField(record, "")).toEqual([]);

    // Nested record fields with empty prefix and non-empty prefix.
    expect(
      contributorsForNestedRecordFields(
        record,
        [{ field: "child", record: { fieldContributors: { label: [v1] } } }],
        ["label"],
      ),
    ).toEqual([v1]);
    expect(
      contributorsForNestedRecordFields(
        { fieldContributors: { "legs.0.name": [v0], "legs.0.step": [v2] } },
        [{ field: "legs.0", record: {} }],
        ["name", "step"],
      ),
    ).toEqual([v0, v2]);
    expect(
      contributorsForNestedRecordFields(
        { contributors: [v0] },
        [{ field: "legs.0", record: {} }],
        [],
      ),
    ).toEqual([]);

    // captureResultContributors uniform vs mixed envelope without intermediate Set allocation.
    expect(captureResultContributors({}, [])).toEqual([]);
    expect(
      captureResultContributors({}, [v0, { ...v0, attributionText: "Second notice" }]),
    ).toEqual([v0, { ...v0, attributionText: "Second notice" }]);
    expect(captureResultContributors({}, [v0, v1])).toEqual([]);
  });

  it("reads each array index once so changing getters cannot smuggle unvalidated receipts", () => {
    const [valid0, valid1, valid2] = snapshotContributors([
      osmReceipt,
      overpassReceipt,
      thirdReceipt,
    ]);
    if (!valid0 || !valid1 || !valid2) throw new Error("expected validated receipts");
    const unvalidated = {
      sourceId: "smuggled",
      name: "",
      spdxLicense: "MIT",
    } as unknown as Attribution;

    const makeTrickyArray = (items: Attribution[]): Attribution[] => {
      const arr: Attribution[] = new Array(items.length);
      let reads = 0;
      Object.defineProperty(arr, 0, {
        enumerable: true,
        configurable: true,
        get() {
          reads++;
          return reads === 1 ? items[0] : unvalidated;
        },
      });
      for (let i = 1; i < items.length; i++) {
        arr[i] = items[i] as Attribution;
      }
      return arr;
    };

    expect(snapshotContributors(makeTrickyArray([valid0]))).toEqual([valid0]);
    expect(snapshotContributors(makeTrickyArray([valid0, valid1]))).toEqual([valid0, valid1]);
    expect(snapshotContributors(makeTrickyArray([valid0, valid1, valid2]))).toEqual([
      valid0,
      valid1,
      valid2,
    ]);
    expect(contributorsForRecords([{ contributors: makeTrickyArray([valid0]) }])).toEqual([valid0]);
    expect(
      contributorsForRecordFields(
        { fieldContributors: { name: makeTrickyArray([valid0, valid1]) } },
        ["name"],
      ),
    ).toEqual([valid0, valid1]);
  });

  describe.each([1, 2, 3])("changing getters in a group of %i", (length) => {
    function changingGroup() {
      const group = Array<Attribution>(length).fill(overpassReceipt);
      let reads = 0;
      Object.defineProperty(group, 0, {
        get() {
          return ++reads === 1 ? { sourceId: "invalid", name: "" } : osmReceipt;
        },
      });
      return group;
    }

    it("drops the entire group when the first read is invalid", () => {
      expect(snapshotContributors(changingGroup())).toEqual([]);
    });

    it("serializes the rejected group as empty without rereading it", () => {
      expect(serializeContributors(changingGroup())).toBe("[]");
    });
  });

  describe.each([2, 3])("mutable receipts in a group of %i", (length) => {
    function repairableGroup() {
      const first = { sourceId: "first", name: "" };
      const group = Array<Attribution>(length).fill(overpassReceipt);
      group[0] = first;
      Object.defineProperty(group, 1, {
        get() {
          first.name = "Repaired";
          return overpassReceipt;
        },
      });
      return group;
    }

    it("rejects an invalid receipt before a later getter can repair it", () => {
      expect(snapshotContributors(repairableGroup())).toEqual([]);
    });

    it("serializes an invalid group as empty before a later getter can repair it", () => {
      expect(serializeContributors(repairableGroup())).toBe("[]");
    });
  });

  it("ignores inherited receipt serialization cache entries", () => {
    const receipts = snapshotContributors([
      { sourceId: "a", name: "A" },
      { sourceId: "b", name: "B" },
    ]);
    const json = Object.getOwnPropertyDescriptor(Object.prototype, "json");
    const single = Object.getOwnPropertyDescriptor(Object.prototype, "singleJson");
    let one: string;
    let both: string;
    try {
      Object.defineProperties(Object.prototype, {
        json: { configurable: true, value: "inherited" },
        singleJson: { configurable: true, value: "inherited" },
      });
      one = serializeContributors(receipts.slice(0, 1));
      both = serializeContributors(receipts);
    } finally {
      if (json) Object.defineProperty(Object.prototype, "json", json);
      else Reflect.deleteProperty(Object.prototype, "json");
      if (single) Object.defineProperty(Object.prototype, "singleJson", single);
      else Reflect.deleteProperty(Object.prototype, "singleJson");
    }
    expect(one).toBe('[{"sourceId":"a","name":"A"}]');
    expect(both).toBe('[{"sourceId":"a","name":"A"},{"sourceId":"b","name":"B"}]');
  });

  it("projects each displayed array field before the next getter changes the record", () => {
    const record = { contributors: [osmReceipt] };
    const fields = ["name", "city"];
    Object.defineProperty(fields, 1, {
      get() {
        record.contributors = [overpassReceipt];
        return "city";
      },
    });
    expect(contributorsForRecordFields(record, fields)).toEqual([osmReceipt, overpassReceipt]);
  });

  it("captures contributors at each field yield before the generator mutates the record", () => {
    const record = { contributors: [osmReceipt] };
    function* fields() {
      yield "name";
      record.contributors = [overpassReceipt];
      yield "city";
      record.contributors = [thirdReceipt];
    }
    expect(contributorsForRecordFields(record, fields())).toEqual([osmReceipt, overpassReceipt]);
  });

  it("fully consumes arbitrary iterables when field maps are absent so throws propagate", () => {
    const [v0] = snapshotContributors([osmReceipt]);
    if (!v0) throw new Error("expected validated receipt");

    const throwingFields = function* (): Generator<string> {
      yield "name";
      throw new Error("iterable failed");
    };

    expect(() => contributorsForFields(undefined, throwingFields())).toThrow("iterable failed");
    expect(() => contributorsForRecordFields({ contributors: [v0] }, throwingFields())).toThrow(
      "iterable failed",
    );

    let consumed = 0;
    const trackingFields = function* (): Generator<string> {
      consumed++;
      yield "name";
      consumed++;
      yield "city";
    };
    expect(contributorsForFields(undefined, trackingFields())).toEqual([]);
    expect(consumed).toBe(2);

    consumed = 0;
    expect(contributorsForRecordFields({ contributors: [v0] }, trackingFields())).toEqual([v0]);
    expect(consumed).toBe(2);
  });
});

describe("displayed contributor selection", () => {
  it("uses the records and fields yielded by custom array iterators", () => {
    const records = [{ contributors: [osmReceipt] }];
    records[Symbol.iterator] = () => [{ contributors: [thirdReceipt] }].values();
    expect(contributorsForRecords(records)).toEqual([thirdReceipt]);

    const fields = ["hidden"];
    fields[Symbol.iterator] = () => ["shown"].values();
    expect(contributorsForFields({ hidden: [osmReceipt], shown: [thirdReceipt] }, fields)).toEqual([
      thirdReceipt,
    ]);
  });

  it("consumes displayed fields even when no field map was captured", () => {
    const fields: string[] = [];
    fields[Symbol.iterator] = () => {
      throw new Error("cannot enumerate fields");
    };
    expect(() => contributorsForFields(undefined, fields)).toThrow("cannot enumerate fields");
  });

  it("projects the same descendant that established ownership", () => {
    let reads = 0;
    const entry = {
      field: "child",
      get record() {
        return { contributors: [++reads === 1 ? thirdReceipt : osmReceipt] };
      },
    };
    expect(contributorsForNestedRecordFields({}, [entry], ["name"])).toEqual([thirdReceipt]);
    expect(reads).toBe(1);
  });
});

it("credits the descendant yielded by a custom array iterator", () => {
  const descendants = [{ field: "child", record: { contributors: [osmReceipt] } }];
  descendants[Symbol.iterator] = () =>
    [{ field: "child", record: { contributors: [thirdReceipt] } }].values();
  expect(contributorsForNestedRecordFields({}, descendants, ["name"])).toEqual([thirdReceipt]);
});

it("uses indexed display fields whether or not a nested path needs a prefix", () => {
  const fields = ["name"];
  fields[Symbol.iterator] = () => ["hidden"].values();
  const root = {
    fieldContributors: {
      name: [osmReceipt],
      "child.name": [thirdReceipt],
      hidden: [overpassReceipt],
    },
  };
  expect(contributorsForNestedRecordFields(root, [], fields)).toEqual([osmReceipt]);
  expect(contributorsForNestedRecordFields(root, [{ field: "child", record: {} }], fields)).toEqual(
    [thirdReceipt],
  );
});

it("ignores an overridden values method when projecting nested display fields", () => {
  const fields = ["name"];
  fields.values = () => ["hidden"].values();
  const root = { fieldContributors: { name: [osmReceipt], hidden: [overpassReceipt] } };
  expect(contributorsForNestedRecordFields(root, [], fields)).toEqual([osmReceipt]);
});

it("reads all nested field names before projecting any receipts", () => {
  const root = { contributors: [osmReceipt] };
  const fields = ["name", "city"];
  Object.defineProperty(fields, 1, {
    get() {
      root.contributors = [thirdReceipt];
      return "city";
    },
  });
  expect(contributorsForNestedRecordFields(root, [], fields)).toEqual([thirdReceipt]);
  root.contributors = [osmReceipt];
  expect(contributorsForNestedRecordFields(root, [{ field: "child", record: {} }], fields)).toEqual(
    [thirdReceipt],
  );
});
